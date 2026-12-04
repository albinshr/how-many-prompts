import { countBadge } from '../../shared/badge.mjs';

const AGENTS = new Set(['claude-code', 'codex', 'cursor', 'devin', 'gemini']);
const DAY_MS = 24 * 3600 * 1000;
const PROJECT_RE = /^(github|gitlab):(\d+)$/;
const P_RE = /^p_[a-z0-9]{16,32}$/;
const TURN_RE = /^[0-9a-f]{64}$/;
const EVENT_KEYS = ['project', 'agent', 'turn_id', 'ts'];
const MIN_TS = Date.parse('2020-01-01T00:00:00Z');

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'GET') return getBadge(url, request, env, ctx);
    if (request.method === 'POST' && url.pathname === '/api/events') {
      return postEvents(request, env);
    }
    return new Response('not found', { status: 404 });
  },
};

// ---- Badge ----------------------------------------------------------------

async function getBadge(url, request, env, ctx) {
  const m = url.pathname.match(/^\/(github|gitlab|p)\/(.+)\.svg$/);
  if (!m) return new Response('not found', { status: 404 });
  const [, host, rest] = m;
  if (host === 'github' && rest.split('/').length !== 2) {
    return new Response('not found', { status: 404 });
  }

  const cache = caches.default;
  const cached = await cache.match(request);
  if (cached) return cached;

  const style = url.searchParams.get('style') ?? 'flat';
  let total = null;
  if (host === 'p') {
    const row = await env.DB.prepare('SELECT total FROM projects WHERE id = ?')
      .bind(rest).first();
    total = row?.total ?? null;
  } else {
    const nameLc = `${host}:${rest.toLowerCase()}`;
    const row = await env.DB.prepare('SELECT id, total FROM projects WHERE name_lc = ?')
      .bind(nameLc).first();
    if (row) {
      total = row.total;
    } else {
      const id = await lookupRepoId(host, rest, env);
      if (id) {
        const byId = await env.DB.prepare('SELECT total FROM projects WHERE id = ?')
          .bind(`${host}:${id}`).first();
        if (byId) {
          total = byId.total;
          await env.DB.prepare('UPDATE projects SET name = ?, name_lc = ? WHERE id = ?')
            .bind(rest, nameLc, `${host}:${id}`).run();
        }
      }
    }
  }

  const svg = countBadge(total > 0 ? total : null, style);
  const res = new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=60, s-maxage=60',
    },
  });
  ctx.waitUntil(cache.put(request, res.clone()));
  return res;
}

async function lookupRepoId(host, path, env) {
  try {
    const headers = host === 'github'
      ? { 'User-Agent': 'how-many-prompts', Accept: 'application/vnd.github+json' }
      : {};
    if (host === 'github' && env.GITHUB_TOKEN) {
      headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
    }
    const url = host === 'github'
      ? `https://api.github.com/repos/${path}`
      : `https://gitlab.com/api/v4/projects/${encodeURIComponent(path)}`;
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    const body = await res.json();
    return body.id ?? null;
  } catch {
    return null;
  }
}

// ---- Event ingest ---------------------------------------------------------

async function postEvents(request, env) {
  const host = request.headers.get('X-HMP-Host');
  if (host !== 'github' && host !== 'gitlab') {
    return json({ error: 'bad_host' }, 400);
  }
  const auth = request.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return json({ error: 'bad_token' }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_json' }, 400);
  }
  const events = body?.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > 200) {
    return json({ error: 'bad_events' }, 400);
  }

  const now = Date.now();
  const valid = [];
  let invalid = 0;
  for (const e of events) {
    if (validEvent(e, host, now)) valid.push(e);
    else invalid++;
  }

  const hash = await sha256hex(token);
  const user = await identifyUser(hash, token, host, env, now);
  if (user === 'host_error') return json({ error: 'host_unavailable' }, 503);
  if (!user) return json({ error: 'bad_token' }, 401);

  const allowed = await checkAccess([...new Set(valid.map(e => e.project))], host, token, user, env, now);
  if (allowed === 'host_error') return json({ error: 'host_unavailable' }, 503);

  const ok = valid.filter(e => allowed.has(e.project));
  const denied = valid.length - ok.length;

  const stmts = [];
  for (const e of ok) {
    const day = e.ts.slice(0, 10);
    stmts.push(env.DB.prepare(
      'INSERT INTO counts(project,day,agent,user,n) SELECT ?,?,?,?,1 WHERE NOT EXISTS (SELECT 1 FROM seen WHERE turn_id = ?) ON CONFLICT(project,day,agent,user) DO UPDATE SET n = n + 1',
    ).bind(e.project, day, e.agent, user, e.turn_id));
    stmts.push(env.DB.prepare(
      'UPDATE projects SET total = total + 1, updated_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM seen WHERE turn_id = ?)',
    ).bind(now, e.project, e.turn_id));
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO seen(turn_id) VALUES (?)').bind(e.turn_id));
  }
  let counted = 0;
  if (stmts.length) {
    const results = await env.DB.batch(stmts);
    for (let i = 2; i < results.length; i += 3) counted += results[i].meta.changes;
  }

  return json({ counted, duplicate: ok.length - counted, denied, invalid });
}

function validEvent(e, host, now) {
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return false;
  const keys = Object.keys(e);
  if (keys.length !== EVENT_KEYS.length || !EVENT_KEYS.every(k => keys.includes(k))) return false;
  if (!AGENTS.has(e.agent)) return false;
  if (!TURN_RE.test(e.turn_id)) return false;
  const pm = typeof e.project === 'string' && e.project.match(PROJECT_RE);
  if (pm) {
    if (pm[1] !== host) return false;
  } else if (!P_RE.test(e.project)) {
    return false;
  }
  const t = Date.parse(e.ts);
  if (Number.isNaN(t) || t < MIN_TS || t > now + DAY_MS) return false;
  return true;
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function identifyUser(hash, token, host, env, now) {
  const row = await env.DB.prepare('SELECT user, checked_at FROM tokens WHERE hash = ?')
    .bind(hash).first();
  if (row && now - row.checked_at < DAY_MS) return row.user;

  const url = host === 'github'
    ? 'https://api.github.com/user'
    : 'https://gitlab.com/api/v4/user';
  const headers = { Authorization: `Bearer ${token}` };
  if (host === 'github') headers['User-Agent'] = 'how-many-prompts';
  let res;
  try {
    res = await fetch(url, { headers });
  } catch {
    return 'host_error';
  }
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) return 'host_error';
  const me = await res.json();
  const user = `${host}:${me.id}`;
  await env.DB.prepare(
    'INSERT INTO tokens(hash,user,checked_at) VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET user = excluded.user, checked_at = excluded.checked_at',
  ).bind(hash, user, now).run();
  return user;
}

async function checkAccess(projects, host, token, user, env, now) {
  const allowed = new Set();
  const results = [];
  for (const project of projects) {
    const row = await env.DB.prepare('SELECT ok, checked_at FROM access WHERE user = ? AND project = ?')
      .bind(user, project).first();
    if (row && now - row.checked_at < DAY_MS) {
      if (row.ok) allowed.add(project);
      continue;
    }
    const res = await fetchAccess(project, host, token, user, env, now);
    if (res === 'host_error') return 'host_error';
    if (res.ok) allowed.add(project);
    results.push([project, res.ok ? 1 : 0]);
  }
  for (const [project, ok] of results) {
    await env.DB.prepare(
      'INSERT INTO access(user,project,ok,checked_at) VALUES (?,?,?,?) ON CONFLICT(user,project) DO UPDATE SET ok = excluded.ok, checked_at = excluded.checked_at',
    ).bind(user, project, ok, now).run();
  }
  return allowed;
}

async function fetchAccess(project, host, token, user, env, now) {
  const pm = project.match(PROJECT_RE);
  if (!pm) {
    const row = await env.DB.prepare('SELECT owner_user FROM projects WHERE id = ?')
      .bind(project).first();
    if (!row) {
      await env.DB.prepare(
        'INSERT INTO projects(id,name,name_lc,owner_user,updated_at) VALUES (?,NULL,NULL,?,?)',
      ).bind(project, user, now).run();
      return { ok: true };
    }
    return { ok: row.owner_user === user };
  }
  const [, pHost, id] = pm;
  const url = pHost === 'github'
    ? `https://api.github.com/repositories/${id}`
    : `https://gitlab.com/api/v4/projects/${id}`;
  const headers = { Authorization: `Bearer ${token}` };
  if (pHost === 'github') headers['User-Agent'] = 'how-many-prompts';
  let res;
  try {
    res = await fetch(url, { headers });
  } catch {
    return 'host_error';
  }
  if (res.status === 403 || res.status === 404) return { ok: false };
  if (!res.ok) return 'host_error';
  const repo = await res.json();
  let ok; let name;
  if (pHost === 'github') {
    const p = repo.permissions ?? {};
    ok = Boolean(p.push || p.maintain || p.admin);
    name = repo.full_name;
  } else {
    const p = repo.permissions ?? {};
    ok = Math.max(p.project_access?.access_level ?? 0, p.group_access?.access_level ?? 0) >= 30;
    name = repo.path_with_namespace;
  }
  if (name) {
    await env.DB.prepare(
      'INSERT INTO projects(id,name,name_lc,updated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, name_lc = excluded.name_lc',
    ).bind(project, name, `${pHost}:${name.toLowerCase()}`, now).run();
  }
  return { ok };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
