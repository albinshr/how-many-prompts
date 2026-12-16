import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/hmp.mjs', import.meta.url));
const SVC = `hmp-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
process.env.HMP_KEYCHAIN_SERVICE = SVC;

// Guard: the effective keychain service must never be the real one.
{
  const { KEYCHAIN_SERVICE } = await import('../src/paths.mjs');
  assert.notEqual(KEYCHAIN_SERVICE, 'how-many-prompts');
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const CUTOFF = '2025-06-01T00:00:00.000Z';
const BEFORE = '2025-01-01T00:00:00.000Z';
const AFTER = '2025-07-01T00:00:00.000Z';

function tmp() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-b-'));
  const hmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-bh-'));
  // pretend hooks were installed a while ago
  fs.writeFileSync(path.join(hmp, 'state.json'),
    JSON.stringify({ ignored: [], installedAt: CUTOFF }));
  return { home, hmp };
}
const env = (h, extra = {}) => ({
  ...process.env, HOME: h.home, USERPROFILE: h.home, HMP_HOME: h.hmp, HMP_NO_SYNC: '1',
  HMP_KEYCHAIN_SERVICE: SVC, HMP_GITHUB_CLIENT_ID: '', HMP_NO_BROWSER: '1', ...extra,
});
const run = (args, o = {}) => new Promise(resolve => {
  const c = spawn(process.execPath, [BIN, ...args], { cwd: o.cwd ?? o.env?.HOME, env: o.env });
  let stdout = ''; let stderr = '';
  c.stdout.on('data', d => { stdout += d; });
  c.stderr.on('data', d => { stderr += d; });
  c.stdin.end(o.input);
  const t = setTimeout(() => c.kill('SIGKILL'), 30000);
  c.on('exit', status => { clearTimeout(t); resolve({ status, stdout, stderr }); });
});
const queue = h => {
  try {
    return fs.readFileSync(path.join(h.hmp, 'queue.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map(JSON.parse);
  } catch { return []; }
};
const claudeLine = (over = {}) => JSON.stringify({
  type: 'user', uuid: crypto.randomUUID(), timestamp: BEFORE, cwd: '/tmp/proj',
  message: { role: 'user', content: 'a normal prompt' }, ...over,
});

describe('backfill', () => {
  test('claude-code: only real user prompts before the cutoff count', async () => {
    const h = tmp();
    const dir = path.join(h.home, '.claude/projects/-tmp-x');
    fs.mkdirSync(dir, { recursive: true });
    const keep1 = crypto.randomUUID();
    const keep2 = crypto.randomUUID();
    const rows = [
      claudeLine({ uuid: keep1 }),                                        // string prompt -> yes
      claudeLine({ uuid: keep2, message: { role: 'user', content: [{ type: 'text', text: 'array prompt' }] } }), // -> yes
      claudeLine({ message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }),
      claudeLine({ isSidechain: true }),
      claudeLine({ isMeta: true }),
      claudeLine({ isCompactSummary: true }),
      claudeLine({ message: { role: 'user', content: '<command-name>/foo</command-name>' } }),
      claudeLine({ message: { role: 'user', content: '<local-command-stdout>out' } }),
      claudeLine({ message: { role: 'user', content: 'Caveat: blah' } }),
      claudeLine({ message: { role: 'user', content: '[Request interrupted by user]' } }),
      claudeLine({ timestamp: AFTER }),                                   // after cutoff -> no
      '{"not valid',                                                     // junk -> skip
    ];
    fs.writeFileSync(path.join(dir, 's1.jsonl'), rows.join('\n') + '\n');

    const r = await run(['backfill'], { env: env(h), cwd: h.home });
    assert.equal(r.status, 0, r.stderr);
    const q = queue(h);
    assert.equal(q.length, 2);
    assert.deepEqual(q.map(e => e.turn_id).sort(), [
      sha(`claude-code:${keep1}`), sha(`claude-code:${keep2}`),
    ].sort());
    assert.ok(q.every(e => e.agent === 'claude-code'));
    // no prompt text anywhere under HMP_HOME
    const walk = d => fs.readdirSync(d, { withFileTypes: true })
      .flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    for (const f of walk(h.hmp)) {
      const c = fs.readFileSync(f, 'utf8');
      assert.ok(!c.includes('normal prompt') && !c.includes('array prompt'), f);
    }
  });

  test('codex: only user_message events before the cutoff count', async () => {
    const h = tmp();
    const dir = path.join(h.home, '.codex/sessions/2025/01/01');
    fs.mkdirSync(dir, { recursive: true });
    const sid = 'sess-123';
    const rows = [
      JSON.stringify({ type: 'session_meta', timestamp: BEFORE, payload: { id: sid, cwd: '/tmp/repo' } }),
      JSON.stringify({ type: 'event_msg', timestamp: BEFORE, payload: { type: 'user_message', message: 'first' } }),
      JSON.stringify({ type: 'response_item', timestamp: BEFORE, payload: { type: 'message', role: 'user' } }),
      JSON.stringify({ type: 'event_msg', timestamp: BEFORE, payload: { type: 'user_message', message: 'second' } }),
      JSON.stringify({ type: 'event_msg', timestamp: AFTER, payload: { type: 'user_message', message: 'after cutoff' } }),
    ];
    fs.writeFileSync(path.join(dir, 'rollout-1.jsonl'), rows.join('\n') + '\n');
    const r = await run(['backfill'], { env: env(h), cwd: h.home });
    assert.equal(r.status, 0, r.stderr);
    const q = queue(h);
    assert.equal(q.length, 2);
    assert.deepEqual(q.map(e => e.turn_id).sort(), [
      sha(`codex:${sid}:0`), sha(`codex:${sid}:1`),
    ].sort());
  });

  test('re-running does not queue the backfill again', async () => {
    const h = tmp();
    const dir = path.join(h.home, '.claude/projects/-tmp-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 's1.jsonl'), claudeLine() + '\n');
    await run(['backfill'], { env: env(h), cwd: h.home });
    assert.equal(queue(h).length, 1);
    await run(['backfill'], { env: env(h), cwd: h.home });
    assert.equal(queue(h).length, 1);
    // bare hmp also doesn't repeat it
    const r = await run([], { env: env(h), cwd: h.home });
    assert.ok(!r.stdout.includes('Backfilled'));
  });

  test('50k-line transcript streams under ~2s', async () => {
    const h = tmp();
    const dir = path.join(h.home, '.claude/projects/-tmp-x');
    fs.mkdirSync(dir, { recursive: true });
    const N = 50000;
    const f = path.join(dir, 'big.jsonl');
    const fd = fs.openSync(f, 'w');
    for (let i = 0; i < N; i++) {
      fs.writeSync(fd, claudeLine({ uuid: `u-${i}` }) + '\n');
    }
    fs.closeSync(fd);
    const t0 = performance.now();
    const r = await run(['backfill'], { env: env(h), cwd: h.home });
    const ms = performance.now() - t0;
    assert.equal(r.status, 0, r.stderr);
    assert.equal(queue(h).length, N);
    assert.ok(ms < 2000, `took ${ms}ms`);
  });
});
