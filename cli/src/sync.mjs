import fs from 'node:fs';
import { HOME, file, ensureHome, serverUrl, readJson, writeJson, insecureHttpUrl } from './paths.mjs';
import { resolveProject } from './project.mjs';
import { getToken } from './auth.mjs';

const LOCK_STALE_MS = 2 * 60 * 1000;
const BATCH = 10;
const MAX_EVENT_AGE_MS = 89 * 24 * 60 * 60 * 1000;

const readLines = f => {
  try {
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
};

const LOG_MAX_BYTES = 256 * 1024;

function logSync(msg) {
  try {
    const f = file('sync.log');
    try {
      if (fs.statSync(f).size > LOG_MAX_BYTES) {
        const tail = fs.readFileSync(f, 'utf8').slice(-LOG_MAX_BYTES / 2);
        const firstNewline = tail.indexOf('\n');
        fs.writeFileSync(f, firstNewline < 0 ? tail : tail.slice(firstNewline + 1));
      }
    } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${msg}\n`);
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
      const state = readJson('state.json', { ignored: [] });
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
      heldAll.push(...await processEvents(events, state));
      const tmp = file(`held-${process.pid}.tmp`);
      fs.writeFileSync(tmp, heldAll.map(e => JSON.stringify(e)).join('\n') + (heldAll.length ? '\n' : ''));
      fs.renameSync(tmp, file('held.jsonl'));
      for (const f of pendings) fs.rmSync(file(f), { force: true });
    }
  } finally {
    fs.rmSync(file('sync.lock'), { recursive: true, force: true });
  }
}

function addSent(project, credit) {
  if (!credit) return;
  const s = readJson('state.json', { ignored: [] });
  s.sent ??= {};
  s.sent[project] = (s.sent[project] ?? 0) + credit;
  writeJson('state.json', s);
}

function setAuthError(v) {
  const s = readJson('state.json', { ignored: [] });
  if (s.authError === v) return;
  s.authError = v;
  writeJson('state.json', s);
}

async function processEvents(events, state) {
  const kept = [];
  const byCwd = new Map();
  const cutoff = Date.now() - MAX_EVENT_AGE_MS;
  let expired = 0;
  for (const e of events) {
    if (Date.parse(e.ts) < cutoff) { expired++; continue; }
    (byCwd.get(e.cwd) ?? byCwd.set(e.cwd, []).get(e.cwd)).push(e);
  }
  if (expired) logSync(`dropped ${expired} expired events (older than 89 days)`);

  const byProject = new Map();
  for (const [cwd, group] of byCwd) {
    const proj = await resolveProject(cwd);
    if (proj.hold) { kept.push(...group); continue; }
    if (proj.unsupported || state.ignored.includes(proj.project)) continue;
    const list = byProject.get(proj.project) ?? [];
    for (const e of group) {
      list.push({ project: proj.project, agent: e.agent, turn_id: e.turn_id, ts: e.ts, _src: e });
    }
    byProject.set(proj.project, list);
  }

  if (!byProject.size) return kept;
  const pending = [...byProject.values()].flat().map(i => i._src);
  const token = await getToken();
  if (!token) return kept.concat(pending);
  const server = serverUrl();
  if (insecureHttpUrl(server)) {
    logSync('refused insecure HTTP server');
    console.log('Refusing to upload over insecure HTTP. Use HTTPS, or set HMP_ALLOW_INSECURE_HTTP=1 for a trusted private network. Events remain queued.');
    return kept.concat(pending);
  }

  let stop = false;
  for (const [project, items] of byProject) {
    if (stop) { kept.push(...items.map(i => i._src)); continue; }
    for (let i = 0; i < items.length; i += BATCH) {
      const batch = items.slice(i, i + BATCH);
      const eventsBody = batch.map(({ project, agent, turn_id, ts }) => ({ project, agent, turn_id, ts }));
      let status = 0;
      let resp = {};
      try {
        const res = await fetch(`${server}/api/events`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ events: eventsBody }),
        });
        status = res.status;
        try { resp = await res.json(); } catch { await res.text(); }
      } catch {}
      if (status === 200) {
        addSent(project, resp.counted ?? 0);
        if (state.authError) setAuthError(false);
      } else if (status === 400) {
        logSync(`dropped ${batch.length} malformed events (400)`);
      } else {
        kept.push(...items.slice(i).map(b => b._src));
        if (status === 401) setAuthError(true);
        stop = true;
        break;
      }
    }
  }
  return kept;
}
