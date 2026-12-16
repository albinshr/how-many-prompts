import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/hmp.mjs', import.meta.url));
const SVC = `hmp-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
process.env.HMP_KEYCHAIN_SERVICE = SVC;

// Guard: the effective keychain service must never be the real one.
{
  const { KEYCHAIN_SERVICE } = await import('../src/paths.mjs');
  assert.notEqual(KEYCHAIN_SERVICE, 'how-many-prompts');
}

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmp-i-'));
  return { home, hmp: path.join(home, '.how-many-prompts') };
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

const write = (h, rel, content) => {
  const p = path.join(h.home, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};
const rd = (h, rel) => {
  try { return fs.readFileSync(path.join(h.home, rel), 'utf8'); } catch { return null; }
};
const exists = (h, rel) => fs.existsSync(path.join(h.home, rel));

const spawnHook = (wrapper, args, options) => process.platform === 'win32'
  ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/c', wrapper, ...args], options)
  : spawn(wrapper, args, options);

const CLAUDE_FIXTURE = `{
  "hooks": {
    "Stop": [
      {
        "_gstack_source": "gstack-timeline-stop",
        "hooks": [
          {
            "type": "command",
            "command": "/Users/albinshr/.claude/skills/gstack/hosts/claude/hooks/timeline-stop-hook",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
`;

describe('install', () => {
  test('claude fixture: keeps Stop hook, adds ours, idempotent, uninstall restores bytes', async () => {
    const h = tmpHome();
    write(h, '.claude/settings.json', CLAUDE_FIXTURE);
    let r = await run([], { env: env(h), cwd: h.home });
    assert.equal(r.status, 0);
    const installed = JSON.parse(rd(h, '.claude/settings.json'));
    assert.equal(installed.hooks.Stop.length, 1); // untouched
    const ours = installed.hooks.UserPromptSubmit;
    assert.equal(ours.length, 1);
    assert.match(ours[0].hooks[0].command.replaceAll('\\', '/'), /\.how-many-prompts\/bin\/hmp-hook/);
    assert.ok(r.stdout.includes('claude-code: hook added'));

    r = await run([], { env: env(h), cwd: h.home });
    const again = JSON.parse(rd(h, '.claude/settings.json'));
    assert.equal(again.hooks.UserPromptSubmit.length, 1);
    assert.ok(r.stdout.includes('already installed'));

    r = await run(['uninstall'], { env: env(h), cwd: h.home });
    assert.equal(r.status, 0);
    assert.equal(rd(h, '.claude/settings.json'), CLAUDE_FIXTURE);
    assert.ok(r.stdout.includes('Your prompt data is still in'));
    assert.ok(!exists(h, '.how-many-prompts/bin'));
    assert.ok(!exists(h, '.how-many-prompts/cli'));
  });

  test('existing UserPromptSubmit hook stays first and untouched', async () => {
    const h = tmpHome();
    const orig = JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/other/hook', timeout: 3 }] }] },
    }, null, 2) + '\n';
    write(h, '.claude/settings.json', orig);
    await run([], { env: env(h), cwd: h.home });
    const d = JSON.parse(rd(h, '.claude/settings.json'));
    assert.equal(d.hooks.UserPromptSubmit[0].hooks[0].command, '/other/hook');
    assert.equal(d.hooks.UserPromptSubmit.length, 2);
    await run(['uninstall'], { env: env(h), cwd: h.home });
    assert.equal(rd(h, '.claude/settings.json'), orig);
  });

  test('empty agent dirs get files; uninstall deletes the files but keeps dirs', async () => {
    const h = tmpHome();
    for (const d of ['.codex', '.cursor', '.gemini', '.config/devin']) {
      fs.mkdirSync(path.join(h.home, d), { recursive: true });
    }
    await run([], { env: env(h), cwd: h.home });
    assert.ok(exists(h, '.codex/hooks.json'));
    assert.ok(exists(h, '.cursor/hooks.json'));
    assert.ok(exists(h, '.gemini/settings.json'));
    assert.ok(exists(h, '.config/devin/config.json'));
    const cursor = JSON.parse(rd(h, '.cursor/hooks.json'));
    assert.equal(cursor.version, 1);
    const gemini = JSON.parse(rd(h, '.gemini/settings.json'));
    assert.equal(gemini.hooks.BeforeAgent[0].hooks[0].timeout, 5000);
    assert.ok(!('hooksConfig' in gemini)); // flag defaults true; we add nothing
    const codex = JSON.parse(rd(h, '.codex/hooks.json'));
    assert.equal(codex.hooks.UserPromptSubmit[0].hooks[0].timeout, 5);

    await run(['uninstall'], { env: env(h), cwd: h.home });
    for (const f of ['.codex/hooks.json', '.cursor/hooks.json', '.gemini/settings.json', '.config/devin/config.json']) {
      assert.ok(!exists(h, f), f);
    }
    for (const d of ['.codex', '.cursor', '.gemini', '.config/devin']) {
      assert.ok(exists(h, d), d);
    }
  });

  test('missing agent dir gets nothing', async () => {
    const h = tmpHome();
    const r = await run([], { env: env(h), cwd: h.home });
    assert.ok(!exists(h, '.codex'));
    assert.ok(r.stdout.includes('codex: skipped (not installed)'));
  });

  test('malformed JSON skipped, others still install', async () => {
    const h = tmpHome();
    write(h, '.claude/settings.json', '{ // comment\n"hooks": {}}');
    fs.mkdirSync(path.join(h.home, '.codex'));
    const r = await run([], { env: env(h), cwd: h.home });
    assert.equal(rd(h, '.claude/settings.json'), '{ // comment\n"hooks": {}}');
    assert.ok(r.stdout.includes("isn't plain JSON"));
    assert.ok(exists(h, '.codex/hooks.json'));
  });

  test('unexpected hook shapes are preserved and skipped', async () => {
    const h = tmpHome();
    const claudeOrig = JSON.stringify({ hooks: { UserPromptSubmit: { not: 'an array' } } }, null, 2) + '\n';
    const codexOrig = JSON.stringify({ hooks: 'not an object' }, null, 2) + '\n';
    write(h, '.claude/settings.json', claudeOrig);
    write(h, '.codex/hooks.json', codexOrig);
    const r = await run([], { env: env(h), cwd: h.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(rd(h, '.claude/settings.json'), claudeOrig);
    assert.equal(rd(h, '.codex/hooks.json'), codexOrig);
    assert.ok(!r.stdout.includes('claude-code: hook added'));
    assert.ok(r.stdout.includes('unexpected hook shape'));
  });

  test('user edits after install survive uninstall', async () => {
    const h = tmpHome();
    fs.mkdirSync(path.join(h.home, '.cursor'));
    await run([], { env: env(h), cwd: h.home });
    const p = path.join(h.home, '.cursor/hooks.json');
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    d.custom = true;
    d.hooks.beforeSubmitPrompt.push({ command: '/user/added' });
    fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
    await run(['uninstall'], { env: env(h), cwd: h.home });
    const after = JSON.parse(rd(h, '.cursor/hooks.json'));
    assert.equal(after.custom, true);
    assert.deepEqual(after.hooks.beforeSubmitPrompt, [{ command: '/user/added' }]);
  });

  test('windsurf-legacy only without devin dir', async () => {
    const h = tmpHome();
    fs.mkdirSync(path.join(h.home, '.codeium/windsurf'), { recursive: true });
    await run([], { env: env(h), cwd: h.home });
    assert.ok(exists(h, '.codeium/windsurf/hooks.json'));
    const d = JSON.parse(rd(h, '.codeium/windsurf/hooks.json'));
    assert.equal(d.hooks.pre_user_prompt.length, 1);
    assert.match(d.hooks.pre_user_prompt[0].command, /--agent devin/);

    fs.mkdirSync(path.join(h.home, '.config/devin'), { recursive: true });
    const orig = rd(h, '.codeium/windsurf/hooks.json');
    const r = await run([], { env: env(h), cwd: h.home });
    assert.ok(r.stdout.includes('windsurf-legacy: skipped'));
    assert.equal(rd(h, '.codeium/windsurf/hooks.json'), orig);
  });

  test('hook wrapper runs track and degrades silently', async () => {
    const h = tmpHome();
    h.hmp = path.join(h.home, 'custom-hmp-home');
    fs.mkdirSync(path.join(h.home, '.claude'));
    await run([], { env: env(h), cwd: h.home });
    const wrapper = path.join(h.hmp, process.platform === 'win32' ? 'bin/hmp-hook.cmd' : 'bin/hmp-hook');
    if (process.platform !== 'win32') assert.notEqual(fs.statSync(wrapper).mode & 0o111, 0);
    const r = await new Promise(resolve => {
      // agents don't pass HMP_HOME; the wrapper must carry it
      const c = spawnHook(wrapper, ['--agent', 'claude-code'], { env: { ...env(h), HMP_HOME: undefined } });
      let out = ''; let err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      c.stdin.end(JSON.stringify({ cwd: h.home }));
      c.on('exit', status => resolve({ status, out, err }));
    });
    assert.equal(r.status, 0);
    assert.equal(r.out + r.err, '');
    const q = fs.readFileSync(path.join(h.hmp, 'queue.jsonl'), 'utf8').trim().split('\n');
    assert.equal(q.length, 1);
    assert.equal(JSON.parse(q[0]).agent, 'claude-code');

    // bogus baked node path, node not on PATH -> silent exit 0
    const broken = process.platform === 'win32'
      ? fs.readFileSync(wrapper, 'utf8').replace(/^set "HMP_NODE=.*"\r?$/m, 'set "HMP_NODE=C:\\bogus\\node.exe"')
      : fs.readFileSync(wrapper, 'utf8').replace(/^N='.*'$/m, "N='/bogus/node'");
    fs.writeFileSync(wrapper, broken);
    const r2 = await new Promise(resolve => {
      const c = spawnHook(wrapper, ['--agent', 'claude-code'], {
        env: { ...process.env, PATH: process.platform === 'win32' ? 'C:\\nonexistent' : '/nonexistent', HOME: h.home, HMP_HOME: h.hmp },
      });
      let out = ''; let err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      c.stdin.end('{}');
      c.on('exit', status => resolve({ status, out, err }));
    });
    assert.equal(r2.status, 0);
    assert.equal(r2.out + r2.err, '');
    assert.equal(fs.readFileSync(path.join(h.hmp, 'queue.jsonl'), 'utf8').trim().split('\n').length, 1);
  });

  test('staged copy survives running bare hmp from itself', async () => {
    const h = tmpHome();
    fs.mkdirSync(path.join(h.home, '.claude'));
    await run([], { env: env(h), cwd: h.home });
    const staged = path.join(h.hmp, 'cli/bin/hmp.mjs');
    const r = await new Promise(resolve => {
      const c = spawn(process.execPath, [staged], { cwd: h.home, env: env(h) });
      let out = ''; let err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      c.stdin.end();
      c.on('exit', status => resolve({ status, out, err }));
    });
    assert.equal(r.status, 0, r.err);
    assert.ok(exists(h, '.how-many-prompts/cli/bin/hmp.mjs'));
    assert.ok(exists(h, '.how-many-prompts/cli/src/track.mjs'));
    // hook still works
    const w = await new Promise(resolve => {
      const c = spawnHook(path.join(h.hmp, process.platform === 'win32' ? 'bin/hmp-hook.cmd' : 'bin/hmp-hook'), ['--agent', 'claude-code'], { env: env(h) });
      c.stdin.end('{}');
      c.on('exit', status => resolve(status));
    });
    assert.equal(w, 0);
    assert.equal(rd(h, '.how-many-prompts/queue.jsonl').trim().split('\n').length, 1);
  });

  test('install refuses to replace an unrecognized cli directory', async () => {
    const h = tmpHome();
    fs.mkdirSync(path.join(h.hmp, 'cli'), { recursive: true });
    fs.writeFileSync(path.join(h.hmp, 'cli', 'user.txt'), 'keep me');
    fs.mkdirSync(path.join(h.home, '.claude'));
    const r = await run([], { env: env(h), cwd: h.home });
    assert.equal(r.status, 1);
    assert.equal(rd(h, '.how-many-prompts/cli/user.txt'), 'keep me');
    assert.ok(!exists(h, '.claude/settings.json'));
    assert.ok((r.stdout + r.stderr).includes('refusing to replace'));
  });

  test('uninstall preserves unrelated files in bin and backups', async () => {
    const h = tmpHome();
    fs.mkdirSync(path.join(h.home, '.claude'));
    await run([], { env: env(h), cwd: h.home });
    fs.writeFileSync(path.join(h.hmp, 'bin', 'user.txt'), 'keep bin');
    fs.writeFileSync(path.join(h.hmp, 'backups', 'user.txt'), 'keep backup');
    const r = await run(['uninstall'], { env: env(h), cwd: h.home });
    assert.equal(r.status, 0);
    assert.equal(rd(h, '.how-many-prompts/bin/user.txt'), 'keep bin');
    assert.equal(rd(h, '.how-many-prompts/backups/user.txt'), 'keep backup');
  });

  test('uninstall leaves files without our marker byte-identical', async () => {
    const h = tmpHome();
    const orig = '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"/x"}]}]}}';
    write(h, '.cursor/hooks.json', orig);
    const r = await run(['uninstall'], { env: env(h), cwd: h.home });
    assert.equal(rd(h, '.cursor/hooks.json'), orig);
    assert.ok(r.stdout.includes('cursor: nothing to remove'));
  });

  test('backup restore keeps the file mode', async () => {
    if (process.platform === 'win32') return;
    const h = tmpHome();
    const p = write(h, '.claude/settings.json', CLAUDE_FIXTURE);
    fs.chmodSync(p, 0o600);
    await run([], { env: env(h), cwd: h.home });
    if (process.platform !== 'win32') assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    await run(['uninstall'], { env: env(h), cwd: h.home });
    if (process.platform !== 'win32') assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    assert.equal(rd(h, '.claude/settings.json'), CLAUDE_FIXTURE);
  });

  test('hook command quotes apostrophes in the data path', async () => {
    if (process.platform === 'win32') return;
    const h = tmpHome();
    h.hmp = path.join(h.home, "hmp-'data");
    fs.mkdirSync(path.join(h.home, '.claude'));
    await run([], { env: env(h), cwd: h.home });
    const settings = JSON.parse(rd(h, '.claude/settings.json'));
    const command = settings.hooks.UserPromptSubmit[0].hooks[0].command;
    const r = await new Promise(resolve => {
      const c = spawn('sh', ['-c', command], { env: env(h) });
      let out = ''; let err = '';
      c.stdout.on('data', d => { out += d; });
      c.stderr.on('data', d => { err += d; });
      c.stdin.end(JSON.stringify({ cwd: h.home }));
      c.on('exit', status => resolve({ status, out, err }));
    });
    assert.equal(r.status, 0);
    assert.equal(r.out + r.err, '');
    assert.equal(rd(h, "hmp-'data/queue.jsonl").trim().split('\n').length, 1);
  });

  test('codex prints trust note', async () => {
    const h = tmpHome();
    fs.mkdirSync(path.join(h.home, '.codex'));
    const r = await run([], { env: env(h), cwd: h.home });
    assert.ok(r.stdout.includes('Codex: approve'));
    assert.ok(!r.stdout.includes('codex_hooks = true'));
  });
});
