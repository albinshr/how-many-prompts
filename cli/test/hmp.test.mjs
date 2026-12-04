import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/hmp.mjs', import.meta.url));
const SVC = `hmp-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
process.env.HMP_KEYCHAIN_SERVICE = SVC; // before importing auth
process.env.HMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-proc-'));

// Guard: the effective keychain service must never be the real one.
{
  const { KEYCHAIN_SERVICE } = await import('../src/paths.mjs');
  assert.notEqual(KEYCHAIN_SERVICE, 'how-many-prompts');
}

// ---- fake server: our API + GitHub -----------------------------------------
const received = [];
let apiStatus = 200;
let userResponse = { status: 200, body: { id: 7, login: 'tester' } };
const repoResponses = new Map();
let deviceScript = [];
const polls = [];

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString();
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/events' && req.method === 'POST') {
    const parsed = JSON.parse(body);
    received.push(parsed);
    return send(apiStatus, apiStatus === 200
      ? { counted: parsed.events.length, duplicate: 0, denied: 0, invalid: 0 } : {});
  }
  if (req.method === 'GET' && u.pathname.startsWith('/repos/')) {
    const r = repoResponses.get(u.pathname.slice(7));
    return r ? send(r.status, r.body) : send(404, {});
  }
  if (req.method === 'GET' && u.pathname === '/user') {
    return send(userResponse.status, userResponse.body);
  }
  if (u.pathname === '/login/device/code' && req.method === 'POST') {
    return send(200, {
      device_code: 'dc-1', user_code: 'ABCD-1234',
      verification_uri: 'http://x/verify', interval: 1, expires_in: 900,
    });
  }
  if (u.pathname === '/login/oauth/access_token' && req.method === 'POST') {
    polls.push(body);
    return send(200, deviceScript.shift() ?? { error: 'expired_token' });
  }
  send(404, {});
});

let base; let port;
before(async () => {
  await new Promise(r => server.listen(0, r));
  port = server.address().port;
});
after(async () => {
  server.close();
  const { deleteToken } = await import('../src/auth.mjs');
  deleteToken('github');
  deleteToken('gitlab');
});

function tmpenv(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-'));
  // HOME is NOT overridden: macOS `security` locates the login keychain via
  // $HOME, and a temp HOME would hide the real keychain from spawned children.
  return {
    ...process.env,
    HMP_HOME: home,
    HMP_SERVER: `http://127.0.0.1:${port}`,
    HMP_GITHUB_API: `http://127.0.0.1:${port}`,
    HMP_GITHUB_WEB: `http://127.0.0.1:${port}`,
    HMP_KEYCHAIN_SERVICE: SVC,
    HMP_DEVICE_POLL_MS: '1',
    ...extra,
  };
}

// async spawn: the fake server lives in this process, so spawnSync would
// deadlock (parent event loop blocked while the child waits on fetch).
function hmp(args, { input, cwd, env } = {}) {
  return new Promise(resolve => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', d => { stdout += d; });
    c.stderr.on('data', d => { stderr += d; });
    c.stdin.end(input);
    const t = setTimeout(() => c.kill('SIGKILL'), 30000);
    c.on('exit', status => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
}

function mkRepo(env, remote = 'git@github.com:o/pub.git') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-repo-'));
  execFileSync('git', ['init', '-q', dir]);
  if (remote) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote]);
  return dir;
}

const lines = f => {
  try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse); }
  catch { return []; }
};

const tokenize = async (token = 'tok') => {
  const { setToken } = await import('../src/auth.mjs');
  setToken('github', JSON.stringify({ access_token: token }));
};

// ---- 1-2: track -------------------------------------------------------------
describe('track', () => {
  test('queues one clean event, fast, silent, no prompt text', async () => {
    const env = tmpenv({ HMP_NO_SYNC: '1' });
    const repo = mkRepo(env);
    const times = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = await hmp(['track', '--agent', 'claude-code'], {
        env,
        input: JSON.stringify({ session_id: 's', cwd: repo, prompt: 'SECRET-PROMPT-TEXT' }),
      });
      times.push(performance.now() - t0);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, '');
    }
    times.sort((a, b) => a - b);
    console.log(`track wall time median of 5: ${times[2].toFixed(1)}ms`);
    assert.ok(times[2] < 500, `median ${times[2].toFixed(1)}ms >= 500ms`);
    const q = lines(path.join(env.HMP_HOME, 'queue.jsonl'));
    assert.equal(q.length, 5);
    assert.deepEqual(Object.keys(q[0]).sort(), ['agent', 'cwd', 'ts', 'turn_id']);
    const allFiles = fs.readdirSync(env.HMP_HOME)
      .map(f => fs.readFileSync(path.join(env.HMP_HOME, f), 'utf8')).join('');
    assert.ok(!allFiles.includes('SECRET'));
  });

  test('garbage, empty, closed stdin and unwritable home all exit 0 silently', async () => {
    for (const input of ['not json{{{', '', undefined]) {
      const env = tmpenv({ HMP_NO_SYNC: '1' });
      const r = await hmp(['track', '--agent', 'codex'], { env, input });
      assert.equal(r.status, 0, `input=${JSON.stringify(input)}`);
      assert.equal(r.stdout + r.stderr, '');
    }
    const blocker = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-'));
    const fileAsHome = path.join(blocker, 'afile');
    fs.writeFileSync(fileAsHome, 'x');
    const env = tmpenv({ HMP_NO_SYNC: '1', HMP_HOME: fileAsHome });
    const r = await hmp(['track', '--agent', 'codex'], { env, input: '{}' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  });
});

// ---- 3-4: agents ------------------------------------------------------------
describe('agent payloads', () => {
  test('devin: both payloads dedupe to one turn_id, cwd from env', async () => {
    const repo = mkRepo(tmpenv());
    const env = tmpenv({ HMP_NO_SYNC: '1', DEVIN_PROJECT_DIR: repo });
    const native = 'd4f673ee-aaaa-bbbb-cccc-dddddddddddd';
    for (const [agent, payload] of [
      ['claude-code', { hook_event_name: 'UserPromptSubmit', source: 'user', session_id: 'celestial-delphinium', prompt_id: native }],
      ['devin', { agent_action_name: 'pre_user_prompt', trajectory_id: 'celestial-delphinium', execution_id: native, tool_info: { source: 'user' } }],
    ]) {
      const r = await hmp(['track', '--agent', agent], { env, input: JSON.stringify(payload) });
      assert.equal(r.status, 0);
    }
    const sys = await hmp(['track', '--agent', 'devin'], {
      env, input: JSON.stringify({ source: 'system', prompt_id: 'x' }),
    });
    assert.equal(sys.status, 0);
    const q = lines(path.join(env.HMP_HOME, 'queue.jsonl'));
    assert.equal(q.length, 2);
    assert.ok(q.every(e => e.agent === 'devin' && e.cwd === repo));
    assert.equal(q[0].turn_id, q[1].turn_id);
  });

  test('codex and cursor ids are deterministic', async () => {
    const env = tmpenv({ HMP_NO_SYNC: '1' });
    const repo = mkRepo(env);
    const codex = { turn_id: 't-1', cwd: repo };
    await hmp(['track', '--agent', 'codex'], { env, input: JSON.stringify(codex) });
    await hmp(['track', '--agent', 'codex'], { env, input: JSON.stringify(codex) });
    await hmp(['track', '--agent', 'cursor'], {
      env, input: JSON.stringify({ generation_id: 'g-1', workspace_roots: [repo] }),
    });
    await hmp(['track', '--agent', 'cursor'], {
      env, input: JSON.stringify({ generation_id: 'g-1', workspace_roots: [repo] }),
    });
    const q = lines(path.join(env.HMP_HOME, 'queue.jsonl'));
    assert.equal(q[0].turn_id, q[1].turn_id);
    assert.equal(q[2].turn_id, q[3].turn_id);
    assert.notEqual(q[0].turn_id, q[2].turn_id);
    assert.equal(q[2].cwd, repo);
  });
});

// ---- 5-9: sync --------------------------------------------------------------
describe('sync', () => {
  const seed = (env, events) => {
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    fs.appendFileSync(path.join(env.HMP_HOME, 'queue.jsonl'),
      events.map(e => JSON.stringify(e)).join('\n') + '\n');
  };
  const qline = (cwd, n) => ({
    agent: 'codex',
    turn_id: String(n).padStart(64, '0'),
    ts: new Date().toISOString(), cwd,
  });

  test('public repo uploads clean events; devin dup collapses', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    await tokenize();
    const native = 'd4f673ee-aaaa-bbbb-cccc-dddddddddddd';
    const trackEnv = { ...env, HMP_NO_SYNC: '1', DEVIN_PROJECT_DIR: repo };
    await hmp(['track', '--agent', 'devin'], {
      env: trackEnv,
      input: JSON.stringify({ agent_action_name: 'pre_user_prompt', execution_id: native, tool_info: { source: 'user' } }),
    });
    await hmp(['track', '--agent', 'claude-code'], {
      env: trackEnv,
      input: JSON.stringify({ source: 'user', prompt_id: native }),
    });
    const r = await hmp(['sync'], { env });
    assert.equal(r.status, 0, r.stderr);
    const events = received.splice(0).flatMap(b => b.events);
    assert.equal(events.length, 1);
    assert.deepEqual(Object.keys(events[0]).sort(), ['agent', 'project', 'ts', 'turn_id']);
    assert.equal(events[0].project, 'github:11');
    assert.equal(lines(path.join(env.HMP_HOME, 'queue.jsonl')).length, 0);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);
  });

  test('private repo stays local until publish', async () => {
    const env = tmpenv();
    const repo = mkRepo(env, 'git@github.com:o/priv.git');
    repoResponses.set('o/priv', { status: 200, body: { id: 22, full_name: 'o/priv', private: true } });
    await tokenize();
    seed(env, [qline(repo, 1)]);
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.equal(received.length, 0);
    const local = lines(path.join(env.HMP_HOME, 'local.jsonl'));
    assert.equal(local.length, 1);
    assert.equal(local[0].project, 'github:22');

    const pub = await hmp(['publish'], { env, cwd: repo });
    assert.equal(pub.status, 0, pub.stderr + pub.stdout);
    const events = received.splice(0).flatMap(b => b.events);
    assert.equal(events.length, 1);
    assert.equal(events[0].project, 'github:22');
    const state = JSON.parse(fs.readFileSync(path.join(env.HMP_HOME, 'state.json'), 'utf8'));
    assert.ok(state.published.includes('github:22'));
    assert.equal(lines(path.join(env.HMP_HOME, 'local.jsonl')).length, 0);
  });

  test('offline holds, next sync sends; 401 keeps + authError; 400 drops', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    await tokenize();
    seed(env, [qline(repo, 2)]);

    server.close();
    await new Promise(r => setTimeout(r, 50));
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 1);
    await new Promise(r => server.listen(port, r));

    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.equal(received.splice(0).flatMap(b => b.events).length, 1);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);

    apiStatus = 401;
    seed(env, [qline(repo, 3)]);
    await hmp(['sync'], { env });
    assert.equal(received.splice(0).flatMap(b => b.events).length, 1);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 1);
    const st = JSON.parse(fs.readFileSync(path.join(env.HMP_HOME, 'state.json'), 'utf8'));
    assert.equal(st.authError, true);

    apiStatus = 400;
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);
    assert.ok(fs.readFileSync(path.join(env.HMP_HOME, 'sync.log'), 'utf8').includes('400'));
    apiStatus = 200;
  });

  test('queue rotation: line appended mid-sync is not lost', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    await tokenize();
    seed(env, [qline(repo, 4)]);
    let appended = false;
    const orig = received.push.bind(received);
    received.push = b => { // append to queue while sync processes first batch
      if (!appended) { appended = true; seed(env, [qline(repo, 5)]); }
      return orig(b);
    };
    assert.equal((await hmp(['sync'], { env })).status, 0);
    received.push = orig;
    const events = received.splice(0).flatMap(b => b.events);
    assert.equal(events.length, 2);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);
  });

  test('publish waits for a held sync lock, then uploads', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = mkRepo(env, 'git@github.com:o/priv.git');
    repoResponses.set('o/priv', { status: 200, body: { id: 22, full_name: 'o/priv', private: true } });
    await tokenize();
    seed(env, [qline(repo, 7)]);
    await hmp(['sync'], { env });
    assert.equal(lines(path.join(env.HMP_HOME, 'local.jsonl')).length, 1);

    fs.mkdirSync(path.join(env.HMP_HOME, 'sync.lock')); // simulate a live background sync
    const pub = hmp(['publish'], { env, cwd: repo });
    await new Promise(r => setTimeout(r, 1000));
    fs.rmSync(path.join(env.HMP_HOME, 'sync.lock'), { recursive: true, force: true });
    const r = await pub;
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(received.splice(0).flatMap(b => b.events).length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(env.HMP_HOME, 'state.json'), 'utf8'));
    assert.ok(state.published.includes('github:22'));
  });

  test('repo without origin is held, then sent after origin appears', async () => {
    const env = tmpenv();
    const repo = mkRepo(env, null);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    await tokenize();
    seed(env, [qline(repo, 6)]);
    await hmp(['sync'], { env });
    assert.equal(received.length, 0);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 1);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:o/pub.git']);
    await hmp(['sync'], { env });
    assert.equal(received.splice(0).flatMap(b => b.events).length, 1);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);
  });
});

// ---- 10: remote parsing ------------------------------------------------------
describe('parseRemote', () => {
  test('url forms', async () => {
    const { parseRemote } = await import('../src/project.mjs');
    assert.deepEqual(parseRemote('git@github.com:o/r.git'), { host: 'github.com', path: 'o/r' });
    assert.deepEqual(parseRemote('ssh://git@github.com:2222/o/r.git'), { host: 'github.com', path: 'o/r' });
    assert.deepEqual(parseRemote('https://user:pw@github.com/o/r.git'), { host: 'github.com', path: 'o/r' });
    assert.deepEqual(parseRemote('https://gitlab.com/a/b/c.git'), { host: 'gitlab.com', path: 'a/b/c' });
    assert.deepEqual(parseRemote('git@git.example.com:o/r.git'), { host: 'git.example.com', path: 'o/r' });
  });

  test('unknown host gets a stable p_ id', async () => {
    const { resolveProject } = await import('../src/project.mjs');
    const repo = mkRepo(null, 'git@git.example.com:o/r.git');
    const a = await resolveProject(repo);
    const b = await resolveProject(repo);
    assert.match(a.project, /^p_[a-z0-9]{24}$/);
    assert.equal(a.project, b.project);
    assert.equal(a.unverified, true);
  });
});

// ---- 11: device flow ---------------------------------------------------------
describe('login', () => {
  test('pending, slow_down, then token; stored and readable', async () => {
    const env = tmpenv();
    deviceScript = [
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { access_token: 'TOK-123' },
    ];
    const r = await hmp(['login', 'github'], { env: { ...env, HMP_GITHUB_CLIENT_ID: 'cid' } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('ABCD-1234'));
    const { getToken } = await import('../src/auth.mjs');
    assert.equal(await getToken('github'), 'TOK-123');
    assert.equal(polls.length, 3);
    // persisted HMP_SERVER to config.json
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.HMP_HOME, 'config.json'), 'utf8')).server,
      `http://127.0.0.1:${port}`);
  });

  test('expired_token exits 1', async () => {
    const env = tmpenv();
    deviceScript = [{ error: 'expired_token' }];
    const r = await hmp(['login', 'github'], { env: { ...env, HMP_GITHUB_CLIENT_ID: 'cid' } });
    assert.equal(r.status, 1);
  });

  test('no client id exits 1 with a message', async () => {
    const r = await hmp(['login', 'github'], { env: tmpenv() });
    assert.equal(r.status, 1);
    assert.ok(r.stdout.includes("isn't configured"));
  });
});

// ---- 12: keychain ------------------------------------------------------------
describe('keychain', () => {
  test('round trip and no secret in argv', async () => {
    if (process.platform !== 'darwin') return;
    const { setToken, getTokenRaw, deleteToken } = await import('../src/auth.mjs');
    const secret = JSON.stringify({ access_token: 'kt-' + crypto.randomUUID() });
    setToken('github', secret);
    assert.equal(getTokenRaw('github'), secret);
    deleteToken('github');
    assert.equal(getTokenRaw('github'), null);
    // code path: the write goes through `security -i` on stdin, never argv
    const src = fs.readFileSync(fileURLToPath(new URL('../src/auth.mjs', import.meta.url)), 'utf8');
    assert.ok(src.includes("['-i']"));
    assert.ok(!/spawnSync\([^)]*\$\{?secret/.test(src));
  });
});

// ---- status & ignore --------------------------------------------------------
describe('status & ignore', () => {
  const seed = (env, events) => {
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    fs.appendFileSync(path.join(env.HMP_HOME, 'queue.jsonl'),
      events.map(e => JSON.stringify(e)).join('\n') + '\n');
  };
  const qline = (cwd, n) => ({
    agent: 'codex',
    turn_id: String(n).padStart(64, '0'),
    ts: new Date().toISOString(), cwd,
  });
  const pubRepo = env => {
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    return repo;
  };
  const privRepo = env => {
    const repo = mkRepo(env, 'git@github.com:o/priv.git');
    repoResponses.set('o/priv', { status: 200, body: { id: 22, full_name: 'o/priv', private: true } });
    return repo;
  };

  test('public repo: sent counter and badge', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = pubRepo(env);
    await tokenize();
    seed(env, [qline(repo, 11)]);
    await hmp(['sync'], { env, cwd: repo });
    const r = await hmp(['status'], { env, cwd: repo });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('o/pub (github:11, public)'), r.stdout);
    assert.ok(r.stdout.includes('sent: 1'), r.stdout);
    assert.ok(r.stdout.includes('waiting: 0'), r.stdout);
    assert.ok(r.stdout.includes('local only: 0'), r.stdout);
    assert.ok(r.stdout.includes('[![prompts]'), r.stdout);
  });

  test('private repo: local only, Private line, no badge', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = privRepo(env);
    await tokenize();
    seed(env, [qline(repo, 12)]);
    await hmp(['sync'], { env, cwd: repo });
    const r = await hmp(['status'], { env, cwd: repo });
    assert.ok(r.stdout.includes('github:22, private'), r.stdout);
    assert.ok(r.stdout.includes('local only: 1'), r.stdout);
    assert.ok(r.stdout.includes('Private: stays on this machine until you run hmp publish.'), r.stdout);
    assert.ok(!r.stdout.includes('[![prompts]'), r.stdout);
  });

  test('devin duplicates split across syncs count once', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = privRepo(env);
    await tokenize();
    const dup = qline(repo, 13);
    dup.agent = 'devin';
    seed(env, [dup]);
    await hmp(['sync'], { env, cwd: repo });
    seed(env, [dup]);
    await hmp(['sync'], { env, cwd: repo });
    const local = lines(path.join(env.HMP_HOME, 'local.jsonl'));
    assert.equal(local.length, 2); // both landed, same turn_id
    const r = await hmp(['status'], { env, cwd: repo });
    assert.ok(r.stdout.includes('local only: 1'), r.stdout);
  });

  test('ignore drops local events, sync sends nothing, status shows Ignored', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = privRepo(env);
    await tokenize();
    seed(env, [qline(repo, 14)]);
    await hmp(['sync'], { env, cwd: repo });
    assert.equal(lines(path.join(env.HMP_HOME, 'local.jsonl')).length, 1);
    seed(env, [qline(repo, 15)]);

    const ig = await hmp(['ignore'], { env, cwd: repo });
    assert.equal(ig.status, 0);
    assert.ok(ig.stdout.includes("Ignoring o/priv. Prompts here won't be counted."), ig.stdout);
    assert.equal(lines(path.join(env.HMP_HOME, 'local.jsonl')).length, 0);

    await hmp(['sync'], { env, cwd: repo });
    assert.equal(received.splice(0).length, 0);
    const r = await hmp(['status'], { env, cwd: repo });
    assert.ok(r.stdout.includes("Ignored: prompts here aren't counted."), r.stdout);
    assert.ok(!r.stdout.includes('[![prompts]'), r.stdout);
  });

  test('status outside a repo explains and exits 0', async () => {
    const env = tmpenv();
    const r = await hmp(['status'], { env, cwd: os.tmpdir() });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('Could not resolve'), r.stdout);
  });
});
