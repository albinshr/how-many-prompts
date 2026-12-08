import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, file, ensureHome, readJson, writeJson } from './paths.mjs';

const REAL_HOME = os.homedir();
const PKG = fileURLToPath(new URL('..', import.meta.url));
const hookName = process.platform === 'win32' ? 'hmp-hook.cmd' : 'hmp-hook';
const hookPath = () => path.join(HOME, 'bin', hookName);
const normCmd = s => String(s).replace(/[\\/]/g, '/').toLowerCase();
const isOurs = cmd => typeof cmd === 'string' &&
  (normCmd(cmd).includes('/.how-many-prompts/bin/hmp-hook') || normCmd(cmd).includes(normCmd(hookPath())));

const hookCmd = agent => process.platform === 'win32'
  ? `"${hookPath()}" --agent ${agent}`
  : `${sh(hookPath())} --agent ${agent}`;

// grouped: hooks.<event>[] of {matcher?, hooks:[cmdObj]}
// flat:    hooks.<event>[] of {command}
const TARGETS = [
  { agent: 'claude-code', dir: '.claude', file: 'settings.json', event: 'UserPromptSubmit',
    entry: c => ({ hooks: [{ type: 'command', command: c, timeout: 5 }] }) },
  { agent: 'codex', dir: '.codex', file: 'hooks.json', event: 'UserPromptSubmit',
    entry: c => ({ hooks: [{ type: 'command', command: c, timeout: 5 }] }) },
  { agent: 'cursor', dir: '.cursor', file: 'hooks.json', event: 'beforeSubmitPrompt', flat: true,
    newFile: { version: 1 }, entry: c => ({ command: c }) },
  { agent: 'devin', dir: '.config/devin', file: 'config.json', event: 'UserPromptSubmit',
    entry: c => ({ matcher: '', hooks: [{ type: 'command', command: c, timeout: 5 }] }) },
  { agent: 'windsurf-legacy', dir: '.codeium/windsurf', file: 'hooks.json', event: 'pre_user_prompt',
    flat: true, skipIfDir: '.config/devin', hookAgent: 'devin', entry: c => ({ command: c }) },
  { agent: 'gemini', dir: '.gemini', file: 'settings.json', event: 'BeforeAgent',
    entry: c => ({ matcher: '', hooks: [{ type: 'command', name: 'how-many-prompts', command: c, timeout: 5000 }] }) },
];

const sh = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

const stagedMarker = () => path.join(file('cli'), '.hmp-staged');
const stagedCliIsOurs = () => fs.existsSync(stagedMarker());

function stageCli() {
  const self = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  if (self(PKG) !== self(file('cli'))) {
    if (fs.existsSync(file('cli')) && !stagedCliIsOurs()) {
      throw new Error(`refusing to replace ${file('cli')}; use a dedicated HMP_HOME directory`);
    }
    fs.rmSync(file('cli'), { recursive: true, force: true });
    fs.mkdirSync(file('cli'), { recursive: true });
    for (const item of ['bin', 'src', 'package.json']) {
      fs.cpSync(path.join(PKG, item), path.join(file('cli'), item), { recursive: true });
    }
    fs.writeFileSync(stagedMarker(), 'staged by how-many-prompts\n');
  }
  fs.mkdirSync(file('bin'), { recursive: true });
  const cliBin = path.join(HOME, 'cli', 'bin', 'hmp.mjs');
  const win = process.platform === 'win32';
  const lines = win ? [
    '@echo off',
    `set "HMP_HOME=${HOME}"`,
    `set "HMP_NODE=${process.execPath}"`,
    'if not exist "%HMP_NODE%" set "HMP_NODE=node"',
    `"%HMP_NODE%" "${cliBin}" track %* 2>nul`,
    'exit /b 0',
  ] : [
    '#!/bin/sh',
    `export HMP_HOME=${sh(HOME)}`,
    `N=${sh(process.execPath)}`,
    `[ -x "$N" ] || N=$(command -v node 2>/dev/null) || exit 0`,
    `"$N" ${sh(cliBin)} track "$@" 2>/dev/null`,
    'exit 0',
  ];
  const wrapper = lines.join(win ? '\r\n' : '\n') + (win ? '\r\n' : '\n');
  fs.writeFileSync(hookPath(), wrapper, { mode: 0o755 });
}

const indentOf = raw => raw?.match(/\n([ \t]+)\S/)?.[1] ?? '  ';
const hasOurs = (e, flat) => flat ? isOurs(e?.command) : e?.hooks?.some(h => isOurs(h.command));

function targetFile(t) {
  return path.join(REAL_HOME, t.dir, t.file);
}

function backupPath(agent) {
  return path.join(file('backups'), `${agent}.json`);
}

function saveBackup(t, raw, existed, p) {
  const bp = backupPath(t.agent);
  if (fs.existsSync(bp)) return;
  fs.mkdirSync(file('backups'), { recursive: true });
  fs.writeFileSync(bp, JSON.stringify({ path: p, existed, content: raw }));
}

function writeAtomic(p, raw, mode) {
  const tmp = `${p}.hmp-${process.pid}`;
  fs.writeFileSync(tmp, raw, mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmp, p);
}

export function installHooks() {
  ensureHome();
  if (process.env.HMP_SERVER) {
    writeJson('config.json', { ...readJson('config.json', {}), server: process.env.HMP_SERVER });
  }
  stageCli();
  const state = readJson('state.json', { ignored: [] });
  if (!state.installedAt) {
    state.installedAt = new Date().toISOString();
    writeJson('state.json', state);
  }
  for (const t of TARGETS) {
    const dir = path.join(REAL_HOME, t.dir);
    const p = targetFile(t);
    const cmd = hookCmd(t.hookAgent ?? t.agent);
    if (!fs.existsSync(dir) || (t.skipIfDir && fs.existsSync(path.join(REAL_HOME, t.skipIfDir)))) {
      console.log(`${t.agent}: skipped (not installed)`);
      continue;
    }
    const existed = fs.existsSync(p);
    let raw = null; let data = null;
    if (existed) {
      raw = fs.readFileSync(p, 'utf8');
      try { data = JSON.parse(raw); } catch {
        console.log(`Skipped ${t.agent}: ${p} isn't plain JSON; add the hook by hand:`);
        console.log(JSON.stringify(t.entry(cmd), null, 2));
        continue;
      }
    } else {
      data = t.newFile ? { ...t.newFile } : {};
    }

    const badShape = !data || typeof data !== 'object' || Array.isArray(data)
      || (data.hooks != null && (typeof data.hooks !== 'object' || Array.isArray(data.hooks)))
      || (data.hooks?.[t.event] != null && !Array.isArray(data.hooks[t.event]));
    if (badShape) {
      console.log(`Skipped ${t.agent}: ${p} has an unexpected hook shape; add the hook by hand:`);
      console.log(JSON.stringify(t.entry(cmd), null, 2));
      continue;
    }

    const hooks = (data.hooks ??= {});
    const arr = (hooks[t.event] ??= []);
    const before = JSON.stringify(data);
    if (arr.some(e => hasOurs(e, t.flat))) {
      for (const e of arr) {
        if (t.flat && isOurs(e.command)) e.command = cmd;
        else if (!t.flat) for (const h of e.hooks ?? []) if (isOurs(h.command)) h.command = cmd;
      }
      console.log(`${t.agent}: already installed`);
    } else {
      arr.push(t.entry(cmd));
      console.log(`${t.agent}: hook added (${p})`);
    }
    if (JSON.stringify(data) === before) continue;
    saveBackup(t, raw, existed, p);

    const indent = existed ? indentOf(raw) : '  ';
    const trailing = existed ? raw.endsWith('\n') : true;
    const mode = existed ? fs.statSync(p).mode & 0o777 : undefined;
    writeAtomic(p, JSON.stringify(data, null, indent) + (trailing ? '\n' : ''), mode);
  }
  console.log('Codex: approve the hook when Codex asks you to trust it.');
  console.log("Cursor: prompts from the cursor-agent CLI aren't counted; Cursor doesn't run beforeSubmitPrompt there yet.");
}

// ---- uninstall -------------------------------------------------------------

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a); const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => deepEqual(a[k], b[k]));
}

// Drop arrays/objects emptied by our removal only when the backup shows the
// key absent or non-empty (an already-empty key is left alone).
function prune(data, t, backup) {
  const hooks = data?.hooks;
  if (!hooks || typeof hooks !== 'object') return;
  for (const ev of Object.keys(hooks)) {
    const arr = hooks[ev];
    if (!Array.isArray(arr)) continue;
    const out = [];
    for (const e of arr) {
      if (t.flat) {
        if (isOurs(e.command)) continue;
      } else if (Array.isArray(e?.hooks)) {
        e.hooks = e.hooks.filter(h => !isOurs(h.command));
        if (!e.hooks.length) continue;
      }
      out.push(e);
    }
    const bArr = backup?.hooks?.[ev];
    if (!out.length && (bArr === undefined || (Array.isArray(bArr) && bArr.length))) {
      delete hooks[ev];
    } else {
      hooks[ev] = out;
    }
  }
  const bHooks = backup && Object.prototype.hasOwnProperty.call(backup, 'hooks');
  const bNonEmpty = bHooks && backup.hooks && typeof backup.hooks === 'object'
    && Object.keys(backup.hooks).length > 0;
  if (!Object.keys(hooks).length && (!bHooks || bNonEmpty)) delete data.hooks;
}

export function uninstallHooks() {
  const backupsDir = file('backups');
  for (const t of TARGETS) {
    const p = targetFile(t);
    const bp = backupPath(t.agent);
    let backup = null;
    try { backup = JSON.parse(fs.readFileSync(bp, 'utf8')); } catch {}
    const exists = fs.existsSync(p);
    if (!exists && !backup) { console.log(`${t.agent}: nothing to remove`); continue; }
    const raw = exists ? fs.readFileSync(p, 'utf8') : null;
    let data = null;
    try { data = raw && JSON.parse(raw); } catch { data = null; }
    if (!data || typeof data !== 'object') {
      if (!exists) console.log(`${t.agent}: nothing to remove`);
      continue; // unparseable and no readable content: leave it alone
    }

    let backupJson = null;
    try { backupJson = backup?.content ? JSON.parse(backup.content) : null; } catch {}
    const before = JSON.stringify(data);
    prune(data, t, backupJson);
    const changed = JSON.stringify(data) !== before;
    const baseline = backup?.existed ? backupJson : (t.newFile ?? {});
    if (backup && deepEqual(data, baseline)) {
      if (backup.existed) {
        writeAtomic(p, backup.content, fs.statSync(p).mode & 0o777);
      } else {
        fs.rmSync(p, { force: true });
      }
      console.log(`${t.agent}: hook removed (${p})`);
    } else if (!changed) {
      console.log(`${t.agent}: nothing to remove`);
    } else {
      const indent = raw ? indentOf(raw) : '  ';
      const trailing = raw ? raw.endsWith('\n') : true;
      writeAtomic(p, JSON.stringify(data, null, indent) + (trailing ? '\n' : ''),
        exists ? fs.statSync(p).mode & 0o777 : undefined);
      console.log(`${t.agent}: hook removed (${p})`);
    }
    fs.rmSync(bp, { force: true });
  }
  fs.rmSync(hookPath(), { force: true });
  try { fs.rmdirSync(path.dirname(hookPath())); } catch {}
  if (stagedCliIsOurs()) fs.rmSync(file('cli'), { recursive: true, force: true });
  try { fs.rmdirSync(backupsDir); } catch {}
  console.log('Your prompt data is still in ~/.how-many-prompts.');
}
