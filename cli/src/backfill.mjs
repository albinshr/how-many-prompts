import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { file, ensureHome, readJson, writeJson } from './paths.mjs';

const REAL_HOME = os.homedir();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

const SKIP_PREFIX = ['<command-name>', '<local-command-', '<command-message>', 'Caveat:'];
const SKIP_EXACT = ['[Request interrupted by user]', '[Request interrupted by user for tool use]'];

async function* lines(p) {
  const rl = readline.createInterface({ input: fs.createReadStream(p), crlfDelay: Infinity });
  for await (const l of rl) if (l) yield l;
}

function* walk(dir, match) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, match);
    else if (e.isFile() && match(e.name)) yield p;
  }
}

function claudeEvent(j) {
  if (j.type !== 'user' || j.message?.role !== 'user') return null;
  if (j.isSidechain || j.isMeta || j.isCompactSummary) return null;
  const c = j.message?.content;
  let text;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some(b => b?.type === 'tool_result')) return null;
    text = c.find(b => b?.type === 'text')?.text;
  } else return null;
  const t = (text ?? '').trim();
  if (!t) return null;
  if (SKIP_PREFIX.some(p => t.startsWith(p)) || SKIP_EXACT.includes(t)) return null;
  if (!j.uuid || !j.timestamp || !j.cwd) return null;
  return { agent: 'claude-code', turn_id: sha(`claude-code:${j.uuid}`), ts: j.timestamp, cwd: j.cwd };
}

async function backfillClaude(cutoff, sink) {
  const root = path.join(REAL_HOME, '.claude', 'projects');
  for (const p of walk(root, n => n.endsWith('.jsonl'))) {
    for await (const l of lines(p)) {
      let j;
      try { j = JSON.parse(l); } catch { continue; }
      const e = claudeEvent(j);
      if (e && e.ts < cutoff) sink(e);
    }
  }
}

async function backfillCodex(cutoff, sink) {
  const root = path.join(process.env.CODEX_HOME ?? path.join(REAL_HOME, '.codex'), 'sessions');
  for (const p of walk(root, n => n.startsWith('rollout-') && n.endsWith('.jsonl'))) {
    let meta = null;
    let n = 0;
    for await (const l of lines(p)) {
      let j;
      try { j = JSON.parse(l); } catch { continue; }
      if (!meta) {
        if (j.type === 'session_meta') meta = j.payload ?? {};
        continue;
      }
      if (j.type === 'event_msg' && j.payload?.type === 'user_message') {
        if (meta.id && meta.cwd && j.timestamp && j.timestamp < cutoff) {
          sink({ agent: 'codex', turn_id: sha(`codex:${meta.id}:${n}`), ts: j.timestamp, cwd: meta.cwd });
        }
        n++;
      }
    }
  }
}

const SOURCES = [
  ['claude-code', backfillClaude, path.join(REAL_HOME, '.claude', 'projects')],
  ['codex', backfillCodex,
    path.join(process.env.CODEX_HOME ?? path.join(REAL_HOME, '.codex'), 'sessions')],
];

export async function backfill() {
  ensureHome();
  const state = readJson('state.json', { published: [], ignored: [] });
  const cutoff = state.installedAt ?? new Date().toISOString();
  const done = state.backfilled ?? {};
  const counts = {};
  for (const [agent, fn, root] of SOURCES) {
    if (done[agent] || !fs.existsSync(root)) continue;
    let n = 0;
    let buf = '';
    const sink = e => { buf += JSON.stringify(e) + '\n'; n++; };
    await fn(cutoff, sink);
    if (buf) fs.appendFileSync(file('queue.jsonl'), buf);
    const s = readJson('state.json', { published: [], ignored: [] });
    (s.backfilled ??= {})[agent] = new Date().toISOString();
    writeJson('state.json', s);
    counts[agent] = n;
  }
  return counts;
}
