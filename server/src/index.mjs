import { countBadge } from '../../shared/badge.mjs';

const AGENTS = new Set(['claude-code', 'codex', 'cursor', 'devin', 'gemini']);
const DAY_MS = 24 * 3600 * 1000;
const PROJECT_RE = /^github:([1-9]\d{0,17})$/;
const TURN_RE = /^[0-9a-f]{64}$/;
const EVENT_KEYS = ['project', 'agent', 'turn_id', 'ts'];
const MIN_TS = Date.parse('2020-01-01T00:00:00Z');
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_EVENT_BODY = 100_000;
const MAX_PROJECTS_PER_BATCH = 5;
const USER_DAILY_EVENT_LIMIT = 2000;
const SEEN_RETENTION_MS = 90 * DAY_MS;
const CACHE_RETENTION_MS = DAY_MS;

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};
const HTML_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const SVG_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'",
};
const JSON_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const BADGE_STYLES = new Set(['flat', 'flat-square', 'for-the-badge']);

function cacheKey(url, params = []) {
  const key = new URL(url);
  key.search = '';
  for (const [name, value] of params) {
    if (value != null) key.searchParams.set(name, value);
  }
  return key.toString();
}

export async function pruneStorage(env, now = Date.now()) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM seen WHERE created_at < ?').bind(now - SEEN_RETENTION_MS),
    env.DB.prepare('DELETE FROM tokens WHERE checked_at < ?').bind(now - CACHE_RETENTION_MS),
    env.DB.prepare('DELETE FROM access WHERE checked_at < ?').bind(now - CACHE_RETENTION_MS),
    env.DB.prepare('DELETE FROM ingest_usage WHERE day < ?').bind(new Date(now).toISOString().slice(0, 10)),
  ]);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const head = request.method === 'HEAD';
    if (request.method === 'GET' || head) {
      let res;
      if (url.pathname === '/') res = await getHome(request, env, ctx);
      else if (url.pathname === '/leaderboards') {
        const target = new URL('/leaderboards/projects', url);
        target.search = url.search;
        res = Response.redirect(target.toString(), 308);
      } else if (url.pathname === '/leaderboards/projects' || url.pathname === '/leaderboards/agents') {
        res = await getLeaderboard(url, request, env, ctx);
      } else if (url.pathname.endsWith('.svg')) res = await getBadge(url, request, env, ctx);
      else res = await getPage(url, env);
      return head ? new Response(null, { status: res.status, headers: res.headers }) : res;
    }
    if (request.method === 'POST' && url.pathname === '/api/events') {
      return postEvents(request, env);
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(pruneStorage(env, Date.now()));
  },
};

async function getHome(request, env, ctx) {
  const cache = caches.default;
  const key = cacheKey(new URL(request.url));
  const cached = await cache.match(key);
  if (cached) return cached;

  const topProjects = await projectLeaderboard(env, 'all', 10);
  const body = `<h1>how many prompts?</h1>`
    + `<p>Count the AI prompts behind your project. One command sets up tracking for your public GitHub repo without uploading prompt text.</p>`
    + `<img class="badge" src="/github/albinshr/how-many-prompts.svg" alt="prompt count badge">`
    + `<h2>Install</h2><p class="command"><span>$</span> npx how-many-prompts</p>`
    + `<p>Then use your coding agent as usual. Each prompt updates the count in the README badge, and the badge links to the live count.</p>`
    + `<p>Version 1 supports public GitHub repositories on macOS, Linux and Windows. Claude Code, Codex, Cursor, Devin and Gemini CLI are supported.</p>`
    + `<h2>Top projects</h2>${renderProjectRows(topProjects)}`
    + `<p><a href="/leaderboards/projects">Full project leaderboard</a></p>`
    + `<h2>Privacy</h2><p>Prompt text never leaves your machine. The event sent here contains only the agent name, project id, timestamp and a one-way turn hash. GitHub tokens are used to verify identity and push access, and are never stored.</p>`
    + `<p><a href="https://github.com/albinshr/how-many-prompts">Source and documentation</a></p>`;
  const res = new Response(shell('how many prompts?', body), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
      ...HTML_SECURITY_HEADERS,
    },
  });
  if (request.method === 'GET') ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---- Project resolution (shared by badge and page) -------------------------

// -> {id, name, total} or null when the project is unknown to us and GitHub.
async function resolveProject(rest, env) {
  const nameLc = `github:${rest.toLowerCase()}`;
  const row = await env.DB.prepare('SELECT id, name, total FROM projects WHERE name_lc = ?')
    .bind(nameLc).first();
  if (row) return row;
  const looked = await lookupRepoId(rest, env);
  if (!looked) return null;
  const byId = await env.DB.prepare('SELECT id, name, total FROM projects WHERE id = ?')
    .bind(`github:${looked.id}`).first();
  if (!byId) return null;
  const canonical = looked.name ?? rest;
  const canonicalLc = `github:${canonical.toLowerCase()}`;
  await env.DB.prepare('UPDATE projects SET name = ?, name_lc = ? WHERE id = ?')
    .bind(canonical, canonicalLc, `github:${looked.id}`).run();
  return { ...byId, name: canonical };
}

async function lookupRepoId(path, env) {
  const cacheKey = `https://hmp-cache/repo-lookup-v2/${encodeURIComponent(path.toLowerCase())}`;
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const body = await cached.json();
    return body.id ? body : null;
  }

  let res;
  try {
    const headers = { 'User-Agent': 'how-many-prompts', Accept: 'application/vnd.github+json' };
    if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
    res = await fetch(`https://api.github.com/repos/${path}`, { headers });
  } catch {
    return null;
  }

  let lookup = { id: 0 };
  let ttl = 300;
  if (res.status === 404) {
    // Negative lookup below.
  } else if (!res.ok) {
    return null;
  } else {
    const body = await res.json();
    if (!body.private && body.id) {
      lookup = { id: body.id, name: body.full_name };
      ttl = 3600;
    }
  }

  await cache.put(cacheKey, new Response(JSON.stringify(lookup), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
  }));
  return lookup.id ? lookup : null;
}

// ---- Badge ----------------------------------------------------------------

async function getBadge(url, request, env, ctx) {
  const m = url.pathname.match(/^\/github\/([^/]+\/[^/]+)\.svg$/);
  if (!m) return new Response('not found', { status: 404 });

  const cache = caches.default;
  const style = url.searchParams.get('style') ?? 'flat';
  const key = cacheKey(url, [['style', BADGE_STYLES.has(style) ? style : null]]);
  const cached = await cache.match(key);
  if (cached) return cached;

  const proj = await resolveProject(m[1], env);
  const svg = countBadge(proj?.total > 0 ? proj.total : null, style);
  const res = new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=60, s-maxage=60',
      ...SVG_SECURITY_HEADERS,
    },
  });
  if (request.method === 'GET') ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---- Project page ---------------------------------------------------------

const AGENT_NAMES = {
  'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor',
  devin: 'Devin', gemini: 'Gemini CLI',
};

const esc = s => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const PAGE_CSS = `
:root{color-scheme:light dark}
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:760px;margin:0 auto;padding:32px 20px 48px;background:#fff;color:#1a1a1a}
a{color:#6E44FF;text-decoration:none}
h1{font-size:22px;margin:0 0 4px}
.muted{color:#767676}
.total{font-size:32px;font-weight:700;margin:16px 0 4px}
.badge{margin:8px 0 24px}
h2{font-size:14px;text-transform:uppercase;letter-spacing:.06em;color:#767676;margin:28px 0 10px}
table{width:100%;border-collapse:collapse}
td{padding:5px 0 5px 12px;font-variant-numeric:tabular-nums;white-space:nowrap}td:first-child{padding-left:0}
.bar{height:8px;border-radius:4px;background:#6E44FF}
.site-nav{display:flex;flex-wrap:wrap;row-gap:8px;justify-content:space-between;align-items:baseline;gap:20px;border-bottom:1px solid #e4dff2;padding-bottom:12px;margin-bottom:32px}
.site-nav a{color:#1a1a1a}.site-nav a.brand{font-weight:700;white-space:nowrap}.site-nav nav a{margin-left:16px}.site-nav nav a:first-child{margin-left:0}
.board td{border-top:1px solid #e4dff2;padding-top:10px;padding-bottom:10px}
.board td:nth-child(2){white-space:normal;overflow-wrap:anywhere}
.board td.agent-name{overflow-wrap:normal}
.board tr:first-child td{border-top:0}
.rank{width:1.5em;color:#6E44FF;font-weight:700}
.count{text-align:right;font-weight:650}
.share{width:4em;text-align:right;color:#767676}
.windows{display:flex;flex-wrap:wrap;gap:16px;margin:18px 0 20px}.windows a{color:#767676;white-space:nowrap}.windows a[aria-current]{color:#1a1a1a;font-weight:700;text-decoration:underline;text-decoration-color:#6E44FF;text-underline-offset:4px}
.command{font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#f5f2ff;border-left:3px solid #6E44FF;padding:12px 14px;overflow-x:auto;white-space:nowrap}
.command span{color:#6E44FF;font-weight:700}
.empty{padding:18px 0;color:#767676}
footer{margin-top:40px;color:#767676;font-size:13px}
@media (max-width:560px){
body{padding:24px 16px 40px}
.board td{padding-left:6px}
.bar-cell{display:none}
}
@media (prefers-color-scheme:dark){
body{background:#14101f;color:#e8e6f0}
.command{background:#211a36}
.site-nav,.board td{border-color:#352c52}
.site-nav a,.windows a[aria-current]{color:#e8e6f0}
.muted,h2,footer,.share,.windows a,.empty{color:#9b93b8}
}`;

function chartSvg(days) {
  const W = 720; const H = 110; const pad = 16;
  const max = Math.max(1, ...days.map(d => d.n));
  const bw = W / days.length;
  const bars = days.map((d, i) => {
    const h = Math.round(d.n / max * (H - pad));
    return `<rect x="${(i * bw).toFixed(1)}" y="${H - pad - h}" width="${(bw - 1.5).toFixed(1)}" height="${h}" fill="#6E44FF" rx="1"><title>${d.day}: ${d.n}</title></rect>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="prompts per day">${bars}`
    + `<text x="0" y="${H - 3}" font-size="10" fill="#9b93b8">${days[0].day}</text>`
    + `<text x="${W}" y="${H - 3}" font-size="10" fill="#9b93b8" text-anchor="end">${days[days.length - 1].day}</text></svg>`;
}

function shell(title, body) {
  const nav = `<header class="site-nav"><a class="brand" href="/">how many prompts?</a><nav><a href="/leaderboards/projects">Projects</a><a href="/leaderboards/agents">Agents</a></nav></header>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Count the AI prompts behind public GitHub projects."><title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body>${nav}${body}<footer>Add yours: <code>npx how-many-prompts</code></footer></body></html>`;
}

// ---- Leaderboards ----------------------------------------------------------

const WINDOWS = new Map([
  ['7d', { label: '7 days', days: 7 }],
  ['30d', { label: '30 days', days: 30 }],
  ['all', { label: 'all time', days: null }],
]);

function windowKey(value) {
  return WINDOWS.has(value) ? value : '30d';
}

function cutoffFor(days) {
  return new Date(Date.now() - (days - 1) * DAY_MS).toISOString().slice(0, 10);
}

async function projectLeaderboard(env, key, limit = 100) {
  const win = WINDOWS.get(key);
  if (!win.days) {
    const { results } = await env.DB.prepare(
      'SELECT id, name, total n FROM projects WHERE name IS NOT NULL AND total > 0 ORDER BY total DESC, name_lc ASC LIMIT ?',
    ).bind(limit).all();
    return results;
  }
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.name, SUM(c.n) n
     FROM counts c JOIN projects p ON p.id = c.project
     WHERE c.day >= ? AND p.name IS NOT NULL
     GROUP BY c.project HAVING SUM(c.n) > 0
     ORDER BY n DESC, p.name_lc ASC LIMIT ?`,
  ).bind(cutoffFor(win.days), limit).all();
  return results;
}

async function agentLeaderboard(env, key) {
  const win = WINDOWS.get(key);
  const time = win.days ? 'AND c.day >= ?' : '';
  const stmt = env.DB.prepare(
    `SELECT c.agent, SUM(c.n) n
     FROM counts c JOIN projects p ON p.id = c.project
     WHERE p.name IS NOT NULL ${time}
     GROUP BY c.agent HAVING SUM(c.n) > 0
     ORDER BY n DESC, c.agent ASC`,
  );
  const { results } = await (win.days ? stmt.bind(cutoffFor(win.days)) : stmt).all();
  return results;
}

function projectHref(name) {
  return `/github/${String(name).split('/').map(encodeURIComponent).join('/')}`;
}

function renderProjectRows(rows) {
  if (!rows.length) return '<p class="empty">No public projects tracked yet.</p>';
  const body = rows.map((r, i) => `<tr><td class="rank">${i + 1}</td>`
    + `<td><a href="${esc(projectHref(r.name))}">${esc(r.name)}</a></td>`
    + `<td class="count">${r.n.toLocaleString('en-US')}</td></tr>`).join('');
  return `<table class="board"><tbody>${body}</tbody></table>`;
}

function renderAgentRows(rows) {
  if (!rows.length) return '<p class="empty">No prompts counted yet.</p>';
  const total = rows.reduce((sum, r) => sum + r.n, 0);
  const body = rows.map((r, i) => {
    const pct = Math.round(r.n / total * 100);
    return `<tr><td class="rank">${i + 1}</td>`
      + `<td class="agent-name">${esc(AGENT_NAMES[r.agent] ?? r.agent)}</td>`
      + `<td class="count">${r.n.toLocaleString('en-US')}</td>`
      + `<td class="share">${pct}%</td>`
      + `<td class="bar-cell" style="width:35%"><div class="bar" style="width:${pct}%"></div></td></tr>`;
  }).join('');
  return `<table class="board"><tbody>${body}</tbody></table>`;
}

function windowNav(current) {
  const links = [...WINDOWS].map(([key, win]) =>
    `<a href="?window=${key}"${key === current ? ' aria-current="page"' : ''}>${win.label}</a>`,
  ).join('');
  return `<nav class="windows" aria-label="Time window">${links}</nav>`;
}

async function getLeaderboard(url, request, env, ctx) {
  const cache = caches.default;
  const agents = url.pathname === '/leaderboards/agents';
  const win = windowKey(url.searchParams.get('window') ?? '30d');
  const key = cacheKey(url, [['window', win]]);
  const cached = await cache.match(key);
  if (cached) return cached;

  const rows = agents ? await agentLeaderboard(env, win) : await projectLeaderboard(env, win);
  const title = agents ? 'Agent leaderboard' : 'Top projects by prompts';
  const note = agents
    ? 'Aggregate counted prompts across tracked public GitHub repositories.'
    : 'Public GitHub repositories ranked by counted prompts. Counts are self-reported by contributors with push access.';
  const body = `<h1>${title}</h1><p class="muted">${note}</p>${windowNav(win)}`
    + (agents ? renderAgentRows(rows) : renderProjectRows(rows));
  const res = new Response(shell(title, body), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=120, s-maxage=120',
      ...HTML_SECURITY_HEADERS,
    },
  });
  if (request.method === 'GET') ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function renderPage(proj, path, env) {
  const today = new Date();
  const cutoff = new Date(today - 89 * DAY_MS).toISOString().slice(0, 10);
  const [{ results: dayRows }, { results: agentRows }] = await env.DB.batch([
    env.DB.prepare('SELECT day, SUM(n) n FROM counts WHERE project = ? AND day >= ? GROUP BY day')
      .bind(proj.id, cutoff),
    env.DB.prepare('SELECT agent, SUM(n) n FROM counts WHERE project = ? GROUP BY agent ORDER BY n DESC')
      .bind(proj.id),
  ]);
  const byDay = new Map(dayRows.map(r => [r.day, r.n]));
  const days = [];
  for (let i = 89; i >= 0; i--) {
    const d = new Date(today - i * DAY_MS).toISOString().slice(0, 10);
    days.push({ day: d, n: byDay.get(d) ?? 0 });
  }

  const rows = agentRows.map(r => {
    const pct = Math.round(r.n / proj.total * 100);
    return `<tr><td>${esc(AGENT_NAMES[r.agent] ?? r.agent)}</td>`
      + `<td style="text-align:right">${r.n.toLocaleString('en-US')}</td>`
      + `<td style="text-align:right;width:3em">${pct}%</td>`
      + `<td style="width:40%"><div class="bar" style="width:${pct}%"></div></td></tr>`;
  }).join('');
  const total = `${proj.total.toLocaleString('en-US')} ${proj.total === 1 ? 'prompt' : 'prompts'}`;
  const body = `<h1><a href="https://github.com/${esc(proj.name)}">${esc(proj.name)}</a></h1>`
    + `<p class="muted">${esc(proj.id)}</p>`
    + `<img class="badge" src="${path}.svg?v=${proj.total}" alt="prompt count badge">`
    + `<p class="total">${total}</p>`
    + `<h2>Last 90 days</h2>${chartSvg(days)}`
    + `<h2>By agent</h2><table>${rows}</table>`;
  return shell(`${proj.name}: ${total}`, body);
}

function renderUntracked(rest, path) {
  const body = `<h1>${esc(rest)}</h1>`
    + `<img class="badge" src="${path}.svg" alt="prompt count badge">`
    + `<p>${esc(rest)} isn't tracked yet.</p>`
    + `<p>Type a prompt in a supported coding agent, then refresh this page. Private and non-GitHub repositories are not counted.</p>`;
  return shell(`${rest} isn't tracked yet`, body);
}

async function getPage(url, env) {
  const m = url.pathname.match(/^\/github\/([^/]+\/[^/]+)$/);
  if (!m) return new Response('not found', { status: 404 });

  const proj = await resolveProject(m[1], env);
  const tracked = proj && proj.total > 0;
  const html = tracked
    ? await renderPage(proj, url.pathname, env)
    : renderUntracked(m[1], url.pathname);
  return new Response(html, {
    status: tracked ? 200 : 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...HTML_SECURITY_HEADERS,
    },
  });
}

// ---- Event ingest ---------------------------------------------------------

async function readTextLimited(request, maxBytes) {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function postEvents(request, env) {
  const auth = request.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return json({ error: 'bad_token' }, 401);

  const text = await readTextLimited(request, MAX_EVENT_BODY);
  if (text == null) return json({ error: 'body_too_large' }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'bad_json' }, 400);
  }
  const events = body?.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > 200) {
    return json({ error: 'bad_events' }, 400);
  }
  if (new Set(events.map(e => e?.project)).size > MAX_PROJECTS_PER_BATCH) {
    return json({ error: 'bad_events' }, 400);
  }

  const now = Date.now();
  const valid = [];
  let invalid = 0;
  for (const e of events) {
    if (validEvent(e, now)) valid.push(e);
    else invalid++;
  }

  const hash = await sha256hex(token);
  const user = await identifyUser(hash, token, env, now);
  if (user === 'host_error') return json({ error: 'host_unavailable' }, 503);
  if (!user) return json({ error: 'bad_token' }, 401);

  const receiptDay = new Date(now).toISOString().slice(0, 10);
  if (await usageAtLimit(user, receiptDay, env)) return rateLimited(now);

  const allowed = await checkAccess([...new Set(valid.map(e => e.project))], token, user, env, now);
  if (allowed === 'host_error') return json({ error: 'host_unavailable' }, 503);
  if (!(await reserveEvents(user, receiptDay, valid.length, env))) return rateLimited(now);

  const ok = valid.filter(e => allowed.has(e.project));
  const denied = valid.length - ok.length;

  const stmts = [];
  for (const e of ok) {
    const day = new Date(Date.parse(e.ts)).toISOString().slice(0, 10);
    stmts.push(env.DB.prepare(
      'INSERT INTO counts(project,day,agent,user,n) SELECT ?,?,?,?,1 WHERE NOT EXISTS (SELECT 1 FROM seen WHERE turn_id = ?) ON CONFLICT(project,day,agent,user) DO UPDATE SET n = n + 1',
    ).bind(e.project, day, e.agent, user, e.turn_id));
    stmts.push(env.DB.prepare(
      'UPDATE projects SET total = total + 1, updated_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM seen WHERE turn_id = ?)',
    ).bind(now, e.project, e.turn_id));
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO seen(turn_id,created_at) VALUES (?,?)').bind(e.turn_id, now));
  }
  let counted = 0;
  if (stmts.length) {
    const results = await env.DB.batch(stmts);
    for (let i = 2; i < results.length; i += 3) counted += results[i].meta.changes;
  }

  return json({ counted, duplicate: ok.length - counted, denied, invalid });
}

function validEvent(e, now) {
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return false;
  const keys = Object.keys(e);
  if (keys.length !== EVENT_KEYS.length || !EVENT_KEYS.every(k => keys.includes(k))) return false;
  if (!AGENTS.has(e.agent)) return false;
  if (!TURN_RE.test(e.turn_id)) return false;
  if (typeof e.project !== 'string' || !PROJECT_RE.test(e.project)) return false;
  if (typeof e.ts !== 'string' || !TS_RE.test(e.ts)) return false;
  const t = Date.parse(e.ts);
  if (Number.isNaN(t) || t < MIN_TS || t > now + DAY_MS) return false;
  return true;
}

function secondsUntilNextDay(now) {
  const midnight = Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
  return Math.max(1, Math.ceil((midnight - now) / 1000));
}

function rateLimited(now) {
  const retryAfter = secondsUntilNextDay(now);
  const res = json({ error: 'rate_limited', retry_after: retryAfter }, 429);
  res.headers.set('Retry-After', String(retryAfter));
  return res;
}

async function usageAtLimit(user, day, env) {
  const row = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
    .bind(user, day).first();
  return (row?.n ?? 0) >= USER_DAILY_EVENT_LIMIT;
}

async function reserveEvents(user, day, amount, env) {
  if (!amount) return true;
  const result = await env.DB.prepare(
    'INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?) ON CONFLICT(user,day) DO UPDATE SET n = n + excluded.n WHERE ingest_usage.n + excluded.n <= ?',
  ).bind(user, day, amount, USER_DAILY_EVENT_LIMIT).run();
  return result.meta.changes === 1;
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function identifyUser(hash, token, env, now) {
  const row = await env.DB.prepare('SELECT user, checked_at FROM tokens WHERE hash = ?')
    .bind(hash).first();
  if (row && now - row.checked_at < DAY_MS) return row.user;

  let res;
  try {
    res = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'how-many-prompts' },
    });
  } catch {
    return 'host_error';
  }
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) return 'host_error';
  const me = await res.json();
  const user = `github:${me.id}`;
  await env.DB.prepare(
    'INSERT INTO tokens(hash,user,checked_at) VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET user = excluded.user, checked_at = excluded.checked_at',
  ).bind(hash, user, now).run();
  return user;
}

async function checkAccess(projects, token, user, env, now) {
  const allowed = new Set();
  const results = [];
  for (const project of projects) {
    const row = await env.DB.prepare('SELECT ok, checked_at FROM access WHERE user = ? AND project = ?')
      .bind(user, project).first();
    if (row && now - row.checked_at < DAY_MS) {
      if (row.ok) allowed.add(project);
      continue;
    }
    const res = await fetchAccess(project, token, env, now);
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

async function fetchAccess(project, token, env, now) {
  const id = project.match(PROJECT_RE)[1];
  let res;
  try {
    res = await fetch(`https://api.github.com/repositories/${id}`, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'how-many-prompts' },
    });
  } catch {
    return 'host_error';
  }
  if (res.status === 403 || res.status === 404) return { ok: false };
  if (!res.ok) return 'host_error';
  const repo = await res.json();
  if (repo.private) return { ok: false };
  const p = repo.permissions ?? {};
  const ok = Boolean(p.push || p.maintain || p.admin);
  if (repo.full_name) {
    await env.DB.prepare(
      'INSERT INTO projects(id,name,name_lc,updated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, name_lc = excluded.name_lc',
    ).bind(project, repo.full_name, `github:${repo.full_name.toLowerCase()}`, now).run();
  }
  return { ok };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...JSON_SECURITY_HEADERS },
  });
}
