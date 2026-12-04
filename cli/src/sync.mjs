import fs from 'node:fs';
import { HOME, file, ensureHome, serverUrl, readJson, writeJson } from './paths.mjs';
import { resolveProject } from './project.mjs';
import { getToken } from './auth.mjs';

const LOCK_STALE_MS = 2 * 60 * 1000;
const BATCH = 200;

const readLines = f => {
  try {
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
};

function logSync(msg) {
  try {
    fs.appendFileSync(file('sync.log'), `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

function acquireLock() {
  const lock = file('sync.lock');
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(lock);
      return true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {}
      return false;
    }
  }
  return false;
}

export async function runSync({ wait = false } = {}) {
  ensureHome();
  const deadline = Date.now() + 15000;
  while (!acquireLock()) {
    if (!wait || Date.now() > deadline) {
      if (wait) console.log('Another sync is running; gave up waiting.');
      return;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  try {
    const heldAll = [];
    let first = true;
    let queue;
    while ((queue = readLines(file('queue.jsonl'))).length || first) {
      const state = readJson('state.json', { published: [], ignored: [] });
      if (queue.length) {
        fs.renameSync(file('queue.jsonl'), file(`pending-${Date.now()}-${process.pid}.jsonl`));
      }
      const pendings = fs.readdirSync(HOME).filter(f => f.startsWith('pending-'));
      const events = [];
      const seenTurns = new Set();
      for (const f of pendings) {
        for (const e of readLines(file(f))) {
          if (!seenTurns.has(e.turn_id)) { seenTurns.add(e.turn_id); events.push(e); }
        }
      }
      if (first) {
        for (const e of readLines(file('held.jsonl'))) {
          if (!seenTurns.has(e.turn_id)) { seenTurns.add(e.turn_id); events.push(e); }
        }
        first = false;
      }
      const { kept, locals } = await processEvents(events, state);

      heldAll.push(...kept);
      for (const e of locals) {
        fs.appendFileSync(file('local.jsonl'), JSON.stringify(e) + '\n');
      }
      const tmp = file(`held-${process.pid}.tmp`);
      fs.writeFileSync(tmp, heldAll.map(e => JSON.stringify(e)).join('\n') + (heldAll.length ? '\n' : ''));
      fs.renameSync(tmp, file('held.jsonl'));
      for (const f of pendings) fs.rmSync(file(f), { force: true });
    }
  } finally {
    fs.rmSync(file('sync.lock'), { recursive: true, force: true });
  }
}

// Credit counted+duplicate across the batch's projects, proportionally.
function addSent(batch, credit) {
  if (!credit) return;
  const s = readJson('state.json', { published: [], ignored: [] });
  s.sent ??= {};
  const per = new Map();
  for (const b of batch) per.set(b.project, (per.get(b.project) ?? 0) + 1);
  const entries = [...per];
  let left = credit;
  for (const [i, [p, n]] of entries.entries()) {
    const share = i === entries.length - 1 ? left
      : Math.min(left, Math.round(n / batch.length * credit));
    s.sent[p] = (s.sent[p] ?? 0) + share;
    left -= share;
  }
  writeJson('state.json', s);
}

function setAuthError(v) {
  const s = readJson('state.json', { published: [], ignored: [] });
  if (s.authError === v) return;
  s.authError = v;
  writeJson('state.json', s);
}

async function processEvents(events, state) {
  const kept = [];
  const locals = [];
  const byCwd = new Map();
  for (const e of events) {
    (byCwd.get(e.cwd) ?? byCwd.set(e.cwd, []).get(e.cwd)).push(e);
  }

  const uploads = new Map(); // host -> [{event, project}]
  for (const [cwd, group] of byCwd) {
    const proj = await resolveProject(cwd);
    if (proj.hold) { kept.push(...group); continue; }
    if (state.ignored.includes(proj.project)) continue;
    if (proj.private && !state.published.includes(proj.project)) {
      locals.push(...group.map(e => ({ ...e, project: proj.project })));
      continue;
    }
    const host = proj.project.startsWith('github:') ? 'github'
      : proj.project.startsWith('gitlab:') ? 'gitlab' : 'p_';
    const list = uploads.get(host) ?? [];
    for (const e of group) {
      list.push({ project: proj.project, agent: e.agent, turn_id: e.turn_id, ts: e.ts, _src: e });
    }
    uploads.set(host, list);
  }

  let stop = false;
  for (const [key, items] of uploads) {
    if (stop) { kept.push(...items.map(i => i._src)); continue; }
    let host = key;
    let token = null;
    if (key === 'p_') {
      token = await getToken('github');
      if (!token) { token = await getToken('gitlab'); host = 'gitlab'; }
    } else {
      token = await getToken(key);
    }
    if (!token) { kept.push(...items.map(i => i._src)); continue; }
    for (let i = 0; i < items.length; i += BATCH) {
      const batch = items.slice(i, i + BATCH);
      const eventsBody = batch.map(({ project, agent, turn_id, ts }) => ({ project, agent, turn_id, ts }));
      let status = 0;
      let resp = {};
      try {
        const res = await fetch(`${serverUrl()}/api/events`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-HMP-Host': host,
          },
          body: JSON.stringify({ events: eventsBody }),
        });
        status = res.status;
        try { resp = await res.json(); } catch { await res.text(); }
      } catch {}
      if (status === 200) {
        addSent(batch, (resp.counted ?? 0) + (resp.duplicate ?? 0));
        if (state.authError) setAuthError(false);
      } else if (status === 400) {
        logSync(`dropped ${batch.length} malformed events (400)`);
      } else {
        kept.push(...items.slice(i).map(b => b._src));
        if (status === 401) setAuthError(true);
        else stop = true; // 5xx or network error
        break;
      }
    }
  }
  return { kept, locals };
}
