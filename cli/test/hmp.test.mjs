import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const deviceStarts = [];
let redirectOAuth = false;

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
    if (apiStatus === 307) res.setHeader('Location', '/api/events');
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
    deviceStarts.push(body);
    return send(200, {
      device_code: 'dc-1', user_code: 'ABCD-1234',
      verification_uri: `http://${req.headers.host}/verify`, interval: 1, expires_in: 900,
    });
  }
  if (u.pathname === '/login/oauth/access_token' && req.method === 'POST') {
    polls.push(body);
    if (redirectOAuth) {
      res.setHeader('Location', '/login/oauth/access_token');
      return send(307, {});
    }
    return send(200, deviceScript.shift() ?? { error: 'expired_token' });
  }
  send(404, {});
});

let port;
before(async () => {
  await new Promise(r => server.listen(0, r));
  port = server.address().port;
});
after(async () => {
  server.close();
  const { deleteToken } = await import('../src/auth.mjs');
  deleteToken();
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
    HMP_GITHUB_CLIENT_ID: '',
    HMP_DEVICE_POLL_MS: '1',
    HMP_NO_BROWSER: '1',
    ...(process.platform === 'linux' ? { HMP_ALLOW_FILE_TOKEN: '1' } : {}),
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

const AUTH_URL = pathToFileURL(fileURLToPath(new URL('../src/auth.mjs', import.meta.url))).href;
const authInEnv = (env, body) => execFileSync(process.execPath,
  ['--input-type=module', '-e', `const m = await import(${JSON.stringify(AUTH_URL)}); ${body}`],
  { env, encoding: 'utf8' });
const rawTokenInEnv = env => authInEnv(env, "process.stdout.write(m.getTokenRaw() ?? '')");
const tokenize = (env, token = 'tok') => {
  const secret = JSON.stringify({ access_token: token });
  authInEnv(env, `m.setToken(${JSON.stringify(secret)});`);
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

  test('existing data directory is tightened to owner-only', async () => {
    if (process.platform === 'win32') return;
    const env = tmpenv({ HMP_NO_SYNC: '1' });
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    fs.chmodSync(env.HMP_HOME, 0o755);
    const repo = mkRepo(env);
    const r = await hmp(['track', '--agent', 'codex'], {
      env, input: JSON.stringify({ turn_id: 'perm-1', cwd: repo }),
    });
    assert.equal(r.status, 0);
    assert.equal(fs.statSync(env.HMP_HOME).mode & 0o777, 0o700);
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

  test('explicit non-Devin agents keep their identity and repository inside Devin', async () => {
    const env = tmpenv({ HMP_NO_SYNC: '1', DEVIN_PROJECT_DIR: '/other/devin-project' });
    const repo = mkRepo(env);
    for (const agent of ['codex', 'cursor', 'gemini']) {
      const r = await hmp(['track', '--agent', agent], {
        env, input: JSON.stringify({ cwd: repo, workspace_roots: [repo], source: 'user' }),
      });
      assert.equal(r.status, 0);
    }
    const q = lines(path.join(env.HMP_HOME, 'queue.jsonl'));
    assert.deepEqual(q.map(e => e.agent), ['codex', 'cursor', 'gemini']);
    assert.ok(q.every(e => e.cwd === repo));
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
    tokenize(env);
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

  test('sync sends at most ten events per request for free-tier D1 limits', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
    seed(env, Array.from({ length: 11 }, (_, i) => qline(repo, 700 + i)));
    assert.equal((await hmp(['sync'], { env })).status, 0);
    const batches = received.splice(0);
    assert.deepEqual(batches.map(b => b.events.length), [10, 1]);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);
  });

  test('private repo is ignored without upload', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = mkRepo(env, 'git@github.com:o/priv.git');
    repoResponses.set('o/priv', { status: 404, body: {} });
    tokenize(env);
    seed(env, [qline(repo, 1)]);
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.equal(received.length, 0);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 0);
    const r = await hmp(['status'], { env, cwd: repo });
    assert.ok(r.stdout.includes('not a public GitHub repository'), r.stdout);
  });

  test('plaintext non-loopback server is refused before credentials are sent', async () => {
    const env = tmpenv({ HMP_SERVER: 'http://nonloopback.invalid' });
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
    seed(env, [qline(repo, 9)]);
    const r = await hmp(['sync'], { env });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('insecure HTTP'), r.stdout);
    assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 1);
  });

  test('credential-bearing uploads refuse redirects and retain events', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
    seed(env, [qline(repo, 9)]);
    apiStatus = 307;
    try {
      assert.equal((await hmp(['sync'], { env })).status, 0);
      assert.equal(received.splice(0).length, 1);
      assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 1);
    } finally {
      apiStatus = 200;
    }
  });

  test('offline holds, next sync sends; 401 keeps + authError; 400 drops', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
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

  test('expired events leave every queue before auth or repository resolution', async () => {
    const env = tmpenv();
    const repo = mkRepo(env, null);
    const stale = { ...qline(repo, 1), ts: new Date(Date.now() - 90 * 86400000).toISOString() };
    const recent = { ...qline(repo, 2), ts: new Date(Date.now() - 88 * 86400000).toISOString() };
    seed(env, [stale, recent]);
    fs.writeFileSync(path.join(env.HMP_HOME, 'held.jsonl'), JSON.stringify({ ...stale, turn_id: 'held-stale' }) + '\n');
    fs.writeFileSync(path.join(env.HMP_HOME, 'pending-recovery.jsonl'), JSON.stringify({ ...stale, turn_id: 'pending-stale' }) + '\n');
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.deepEqual(lines(path.join(env.HMP_HOME, 'held.jsonl')), [recent]);
    assert.equal(fs.existsSync(path.join(env.HMP_HOME, 'pending-recovery.jsonl')), false);
    assert.match(fs.readFileSync(path.join(env.HMP_HOME, 'sync.log'), 'utf8'), /expired events/);
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.deepEqual(lines(path.join(env.HMP_HOME, 'held.jsonl')), [recent]);
  });

  test('ignored projects are discarded from queue, held, and recovered pending events', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    fs.writeFileSync(path.join(env.HMP_HOME, 'state.json'), JSON.stringify({ ignored: ['github:11'] }));
    seed(env, [qline(repo, 1)]);
    fs.writeFileSync(path.join(env.HMP_HOME, 'held.jsonl'), JSON.stringify(qline(repo, 2)) + '\n');
    fs.writeFileSync(path.join(env.HMP_HOME, 'pending-recovery.jsonl'), JSON.stringify(qline(repo, 3)) + '\n');
    assert.equal((await hmp(['sync'], { env })).status, 0);
    assert.deepEqual(lines(path.join(env.HMP_HOME, 'held.jsonl')), []);
    assert.equal(fs.existsSync(path.join(env.HMP_HOME, 'pending-recovery.jsonl')), false);
  });

  test('sync.log is truncated when it exceeds the cap', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
    fs.writeFileSync(path.join(env.HMP_HOME, 'sync.log'), 'x\n'.repeat(200 * 1024));
    apiStatus = 400;
    seed(env, [qline(repo, 1)]);
    assert.equal((await hmp(['sync'], { env })).status, 0);
    const log = fs.readFileSync(path.join(env.HMP_HOME, 'sync.log'), 'utf8');
    assert.ok(log.length < 300 * 1024);
    assert.ok(log.includes('dropped'));
    apiStatus = 200;
  });

  test('queue rotation: line appended mid-sync is not lost', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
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

  test('repo without origin is held, then sent after origin appears', async () => {
    const env = tmpenv();
    const repo = mkRepo(env, null);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    tokenize(env);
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

describe('credential transport URLs', () => {
  test('HTTP exceptions accept loopback addresses, not lookalike hostnames', async () => {
    const { insecureHttpUrl } = await import('../src/paths.mjs');
    for (const host of ['localhost', '127.0.0.1', '127.255.255.255', '[::1]']) {
      assert.equal(insecureHttpUrl(`http://${host}`), false, host);
    }
    for (const host of ['127.example.com', '127.0.0.1.example.com', 'localhost.example.com', '128.0.0.1']) {
      assert.equal(insecureHttpUrl(`http://${host}`), true, host);
    }
    assert.equal(insecureHttpUrl('https://github.com'), false);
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

  test('non-GitHub host is unsupported', async () => {
    const { resolveProject } = await import('../src/project.mjs');
    const repo = mkRepo(null, 'git@git.example.com:o/r.git');
    const a = await resolveProject(repo);
    assert.equal(a.unsupported, true);
    assert.equal(a.name, 'o/r');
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
    assert.equal(JSON.parse(rawTokenInEnv(env)).access_token, 'TOK-123');
    assert.equal(polls.length, 3);
    assert.equal(deviceStarts.at(-1).includes('scope='), false);
    // persisted HMP_SERVER to config.json
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.HMP_HOME, 'config.json'), 'utf8')).server,
      `http://127.0.0.1:${port}`);
  });

  test('login retries waiting prompts', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    fs.appendFileSync(path.join(env.HMP_HOME, 'queue.jsonl'), JSON.stringify({
      agent: 'codex', turn_id: 'a'.repeat(64), ts: new Date().toISOString(), cwd: repo,
    }) + '\n');
    received.splice(0);
    deviceScript = [{ access_token: 'TOK-retry' }];
    const r = await hmp(['login'], { env: { ...env, HMP_GITHUB_CLIENT_ID: 'cid' }, cwd: repo });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(received.splice(0).flatMap(b => b.events).length, 1);
  });

  test('expiring token refreshes without client secret before sync', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    authInEnv(env, `m.setToken(${JSON.stringify(JSON.stringify({
      access_token: 'TOK-OLD', refresh_token: 'RT-1', expires_at: Date.now() - 1000,
    }))});`);
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    fs.appendFileSync(path.join(env.HMP_HOME, 'queue.jsonl'), JSON.stringify({
      agent: 'codex', turn_id: 'c'.repeat(64), ts: new Date().toISOString(), cwd: repo,
    }) + '\n');
    received.splice(0);
    deviceScript = [{ access_token: 'TOK-NEW', refresh_token: 'RT-2', expires_in: 3600 }];

    const r = await hmp(['sync'], { env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(received.splice(0).flatMap(b => b.events).length, 1);
    const refresh = polls.at(-1);
    assert.ok(refresh.includes('grant_type=refresh_token'));
    assert.ok(refresh.includes('refresh_token=RT-1'));
    assert.ok(!refresh.includes('client_secret'));

    const saved = JSON.parse(rawTokenInEnv(env));
    assert.equal(saved.access_token, 'TOK-NEW');
    assert.equal(saved.refresh_token, 'RT-2');
  });

  test('device token exchange refuses redirects', async () => {
    const before = polls.length;
    redirectOAuth = true;
    try {
      const r = await hmp(['login'], { env: tmpenv({ HMP_GITHUB_CLIENT_ID: 'cid' }) });
      assert.equal(r.status, 1);
      assert.equal(polls.length - before, 1);
    } finally {
      redirectOAuth = false;
    }
  });

  test('refresh token exchange refuses redirects and preserves queued events', async () => {
    const env = tmpenv();
    const repo = mkRepo(env);
    repoResponses.set('o/pub', { status: 200, body: { id: 11, full_name: 'o/pub', private: false } });
    authInEnv(env, `m.setToken(${JSON.stringify(JSON.stringify({
      access_token: 'TOK-OLD', refresh_token: 'RT-1', expires_at: Date.now() - 1000,
    }))});`);
    fs.writeFileSync(path.join(env.HMP_HOME, 'queue.jsonl'), JSON.stringify({
      agent: 'codex', turn_id: 'c'.repeat(64), ts: new Date().toISOString(), cwd: repo,
    }) + '\n');
    const before = polls.length;
    redirectOAuth = true;
    try {
      assert.equal((await hmp(['sync'], { env })).status, 0);
      assert.equal(polls.length - before, 1);
      assert.equal(lines(path.join(env.HMP_HOME, 'held.jsonl')).length, 1);
      assert.equal(JSON.parse(rawTokenInEnv(env)).refresh_token, 'RT-1');
    } finally {
      redirectOAuth = false;
    }
  });

  test('expired_token exits 1', async () => {
    const env = tmpenv();
    deviceScript = [{ error: 'expired_token' }];
    const r = await hmp(['login', 'github'], { env: { ...env, HMP_GITHUB_CLIENT_ID: 'cid' } });
    assert.equal(r.status, 1);
  });

  test('plaintext non-loopback GitHub endpoints are refused', async () => {
    const r = await hmp(['login'], { env: tmpenv({ HMP_GITHUB_API: 'http://nonloopback.invalid' }) });
    assert.equal(r.status, 1);
    assert.ok(r.stdout.includes('insecure HTTP'), r.stdout);
  });

  test('no client id exits 1 with a message', async () => {
    const r = await hmp(['login', 'github'], { env: tmpenv({ HMP_GH_BIN: '/missing/gh' }) });
    assert.equal(r.status, 1);
    assert.ok(r.stdout.includes('not configured'));
  });

  test('GitHub CLI token fallback requires explicit opt-in', async () => {
    if (process.platform === 'win32') return;
    const env = tmpenv();
    const gh = path.join(env.HMP_HOME, 'fake-gh');
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    fs.writeFileSync(gh, '#!/bin/sh\necho tok-from-gh\n', { mode: 0o755 });

    const blocked = await hmp(['login'], { env: { ...env, HMP_GH_BIN: gh } });
    assert.equal(blocked.status, 1);
    assert.ok(blocked.stdout.includes('HMP_ALLOW_GH_CLI_TOKEN=1'));

    const allowed = await hmp(['login'], {
      env: { ...env, HMP_GH_BIN: gh, HMP_ALLOW_GH_CLI_TOKEN: '1' },
    });
    assert.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
    assert.ok(allowed.stdout.includes('Signed in as tester'));
  });
});

// ---- 12: keychain ------------------------------------------------------------
describe('keychain', () => {
  test('round trip and no secret in argv', async () => {
    if (process.platform !== 'darwin') return;
    const { setToken, getTokenRaw, deleteToken } = await import('../src/auth.mjs');
    const secret = JSON.stringify({ access_token: 'kt-' + crypto.randomUUID() });
    setToken(secret);
    assert.equal(getTokenRaw(), secret);
    deleteToken();
    assert.equal(getTokenRaw(), null);
    // code path: the write goes through `security -i` on stdin, never argv
    const src = fs.readFileSync(fileURLToPath(new URL('../src/auth.mjs', import.meta.url)), 'utf8');
    assert.ok(src.includes("['-i']"));
    assert.ok(!/spawnSync\([^)]*\$\{?secret/.test(src));
  });

  test('linux plaintext fallback requires explicit opt-in', async () => {
    if (process.platform !== 'linux') return;
    const env = tmpenv({ PATH: '/nonexistent', HMP_ALLOW_FILE_TOKEN: '0' });
    const secret = JSON.stringify({ access_token: 'tok-no-opt-in' });
    assert.throws(
      () => authInEnv(env, `m.setToken(${JSON.stringify(secret)});`),
      /HMP_ALLOW_FILE_TOKEN=1/,
    );
  });

  test('linux fallback file is owner-only even when it already exists', async () => {
    if (process.platform !== 'linux') return;
    const env = tmpenv({ PATH: '/nonexistent' });
    fs.mkdirSync(env.HMP_HOME, { recursive: true });
    const tokenPath = path.join(env.HMP_HOME, `${SVC}-github.token`);
    fs.writeFileSync(tokenPath, 'old');
    fs.chmodSync(tokenPath, 0o644);
    tokenize({ ...env, HMP_ALLOW_FILE_TOKEN: '1' });
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
  });
});

// ---- version & logout -------------------------------------------------------
describe('version & logout', () => {
  test('prints the package version', async () => {
    const r = await hmp(['--version'], { env: tmpenv() });
    assert.equal(r.status, 0);
    const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    assert.equal(r.stdout.trim(), pkg.version);
  });

  test('prints help without an error', async () => {
    const r = await hmp(['--help'], { env: tmpenv() });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('Usage: hmp'));
  });

  test('logout removes the stored token', async () => {
    const env = tmpenv();
    tokenize(env, 'tok-logout');
    const r = await hmp(['logout'], { env });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('Signed out'));
    assert.equal(rawTokenInEnv(env), '');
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
    tokenize(env);
    seed(env, [qline(repo, 11)]);
    await hmp(['sync'], { env, cwd: repo });
    const r = await hmp(['status'], { env, cwd: repo });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('o/pub (github:11, public)'), r.stdout);
    assert.ok(r.stdout.includes('counted from this machine: 1'), r.stdout);
    assert.ok(r.stdout.includes('waiting to upload: 0'), r.stdout);
    assert.ok(r.stdout.includes(`live count: http://127.0.0.1:${port}/github/o/pub`), r.stdout);
    assert.ok(r.stdout.includes('[![prompts]'), r.stdout);
    assert.ok(r.stdout.includes('Share the project link or add the badge to your README.'), r.stdout);
    assert.ok(r.stdout.includes('Contributors: run npx -y how-many-prompts in your own checkout and sign in with your own GitHub account.'), r.stdout);
    assert.ok(r.stdout.includes('Only prompts from people with push access count.'), r.stdout);
  });

  test('private repo: unsupported message and no badge', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = privRepo(env);
    repoResponses.set('o/priv', { status: 404, body: {} });
    tokenize(env);
    seed(env, [qline(repo, 12)]);
    await hmp(['sync'], { env, cwd: repo });
    const r = await hmp(['status'], { env, cwd: repo });
    assert.ok(r.stdout.includes('o/priv is not a public GitHub repository'), r.stdout);
    assert.ok(!r.stdout.includes('[![prompts]'), r.stdout);
  });

  test('ignore drops queued events, sync sends nothing, status shows Ignored', async () => {
    received.splice(0);
    const env = tmpenv();
    const repo = pubRepo(env);
    tokenize(env);
    seed(env, [qline(repo, 14)]);

    const ig = await hmp(['ignore'], { env, cwd: repo });
    assert.equal(ig.status, 0);
    assert.ok(ig.stdout.includes("Ignoring o/pub. Prompts here won't be counted."), ig.stdout);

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

  test('bare install explains when sign-in did not finish', async () => {
    const repo = pubRepo(tmpenv());
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-home-'));
    const env = tmpenv({
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HMP_GITHUB_CLIENT_ID: '',
      HMP_GH_BIN: path.join(fakeHome, 'missing-gh'),
      HMP_NO_SYNC: '1',
    });
    const r = await hmp([], { env, cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('GitHub sign-in did not finish'), r.stdout);
    assert.ok(r.stdout.includes('Run hmp login'), r.stdout);
    assert.ok(r.stdout.includes(`live count: http://127.0.0.1:${port}/github/o/pub`), r.stdout);
    assert.ok(!r.stdout.includes('Done. Use your coding agent as usual'), r.stdout);
  });
});
