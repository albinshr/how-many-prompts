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
const GLOBAL_DAILY_EVENT_LIMIT = 250_000;
const GLOBAL_USAGE_USER = '*';
const USER_LOOKUP_BATCH = 10;
const SEEN_RETENTION_MS = 90 * DAY_MS;
const SEEN_PRUNE_BATCH = 1000;
const SEEN_PRUNE_MAX_BATCHES = 100;
const CACHE_RETENTION_MS = DAY_MS;
const INSTALL_PROMPT = 'Install how-many-prompts in this repository. Run `npx how-many-prompts` in the repo root and follow what it prints. If GitHub sign-in appears, show me the URL and code and wait. When it prints the README badge snippet, add it near the top of README.md.';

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
  'Cache-Control': 'no-store',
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

function themeMode(request) {
  const cookies = (request.headers.get('Cookie') ?? '').split(';').map(part => part.trim());
  if (cookies.includes('hmp_theme=dark')) return 'dark';
  if (cookies.includes('hmp_theme=light')) return 'light';
  return 'system';
}

function themeRedirect(request) {
  const url = new URL(request.url);
  const theme = url.pathname === '/theme/dark' ? 'dark' : 'light';
  const back = url.searchParams.get('back') ?? '/';
  const target = back.startsWith('/') && !back.startsWith('//') ? back : '/';
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return new Response(null, {
    status: 303,
    headers: {
      Location: new URL(target, url).toString(),
      'Set-Cookie': `hmp_theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure}`,
      'Cache-Control': 'no-store',
    },
  });
}

export async function pruneStorage(env, now = Date.now()) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM tokens WHERE checked_at < ?').bind(now - CACHE_RETENTION_MS),
    env.DB.prepare('DELETE FROM access WHERE checked_at < ?').bind(now - CACHE_RETENTION_MS),
    env.DB.prepare('DELETE FROM ingest_usage WHERE day < ?').bind(new Date(now).toISOString().slice(0, 10)),
  ]);
  for (let batch = 0; batch < SEEN_PRUNE_MAX_BATCHES; batch++) {
    const result = await env.DB.prepare(
      'DELETE FROM seen WHERE turn_id IN (SELECT turn_id FROM seen WHERE created_at < ? LIMIT ?)',
    ).bind(now - SEEN_RETENTION_MS, SEEN_PRUNE_BATCH).run();
    if (result.meta.changes < SEEN_PRUNE_BATCH) break;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const head = request.method === 'HEAD';
    if (request.method === 'GET' || head) {
      let res;
      if (url.pathname === '/theme/dark' || url.pathname === '/theme/light') res = themeRedirect(request);
      else if (url.pathname === '/') res = await getHome(request, env, ctx);
      else if (url.pathname === '/leaderboards') {
        const target = new URL('/leaderboards/projects', url);
        target.search = url.search;
        res = Response.redirect(target.toString(), 308);
      } else if (url.pathname === '/leaderboards/projects' || url.pathname === '/leaderboards/users' || url.pathname === '/leaderboards/agents') {
        res = await getLeaderboard(url, request, env, ctx);
      } else if (url.pathname.endsWith('.svg')) res = await getBadge(url, request, env, ctx);
      else res = await getPage(url, env, request);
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
  const key = cacheKey(new URL(request.url), [
    ['theme', themeMode(request)],
    ['version', env.CF_VERSION_METADATA?.id ?? 'local'],
  ]);
  const cached = await cache.match(key);
  if (cached) return cached;

  const homeProject = await env.DB.prepare('SELECT total FROM projects WHERE name_lc = ?')
    .bind('github:albinshr/how-many-prompts').first();
  const homeCount = homeProject?.total > 0 ? homeProject.total : null;
  const countNumber = homeCount == null ? '—' : homeCount.toLocaleString('en-US');
  const countLabel = homeCount == null
    ? 'this tool is not tracked yet'
    : `${homeCount === 1 ? 'prompt' : 'prompts'} behind this tool`;
  const body = `<section class="home" aria-labelledby="home-title"><h1 id="home-title">how many prompts?</h1>`
    + `<div class="install"><p class="install-label">Paste this prompt into your coding agent</p><pre class="install-prompt">${esc(INSTALL_PROMPT)}</pre><p class="direct-install">or run <code>npx how-many-prompts</code></p></div>`
    + `<div class="home-bottom"><a class="tool-count" href="/github/albinshr/how-many-prompts"><span class="tool-count-number">${countNumber}</span><span class="tool-count-label">${countLabel}</span></a>`
    + `<p class="privacy"><strong>Privacy.</strong> Prompt text never leaves your machine. Only the agent name, project id, timestamp and a one-way turn hash are uploaded. The server never stores raw GitHub tokens; counts require push access to a public repo.</p></div></section>`;
  const res = new Response(shell('how many prompts?', body, request, true), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
      Vary: 'Cookie',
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

function badgeImg(src, count) {
  const [, width, height] = countBadge(count).match(/width="([\d.]+)" height="(\d+)"/);
  return `<img class="badge" src="${src}" width="${Math.ceil(Number(width))}" height="${height}" alt="prompt count badge">`;
}

const PAGE_CSS = `
:root{color-scheme:light;--paper:#FAFAF8;--surface:#fff;--ink:#1E2028;--muted:#626575;--line:#E5E3DE;--accent:#6E44FF;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
:root[data-theme="dark"]{color-scheme:dark;--paper:#14131A;--surface:#1B1A21;--ink:#F4F3EE;--muted:#A8A5B4;--line:#37343F;--accent:#9A82FF}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit;text-decoration-color:var(--accent);text-underline-offset:3px}
a:hover{color:var(--accent)}
a:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
p{margin:0 0 16px}
h1,h2{margin:0;letter-spacing:-.04em;line-height:1}
h2{font-size:24px}
.site-shell{width:min(1060px,100%);margin:0 auto;padding:0 24px 48px}
.site-nav{min-height:72px;display:flex;align-items:center;justify-content:space-between;gap:20px;border-bottom:1px solid var(--line)}
.brand{font-weight:750;text-decoration:none;white-space:nowrap}
.site-nav nav{display:flex;align-items:center;gap:4px}
.site-nav nav a{display:inline-flex;align-items:center;min-height:44px;padding:0 10px;color:var(--muted);text-decoration:none}
.site-nav nav a:hover{color:var(--ink)}
.muted{color:var(--muted)}
.badge{display:block;width:164px;max-width:100%;height:auto}
.home-shell{min-height:100dvh;padding-bottom:0;display:flex;flex-direction:column}
.home-shell main{flex:1;min-height:0;display:flex}
.home{width:min(760px,100%);margin:auto;padding:clamp(16px,4vh,48px) 0;display:flex;flex-direction:column;justify-content:center;gap:clamp(14px,2.6vh,28px)}
.home h1{font-size:clamp(44px,8vw,84px);line-height:.95;letter-spacing:-.065em}
.install-label{margin:0 0 8px;font-weight:650}
.install-prompt{margin:0;padding:clamp(12px,2vw,16px);border:1px solid var(--line);border-radius:8px;background:var(--surface);font:clamp(12px,1.4vw,14px)/1.45 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;user-select:all}
.direct-install{margin:8px 0 0;color:var(--muted);font-size:14px}
.home-bottom{display:flex;align-items:flex-end;justify-content:space-between;gap:24px;border-top:1px solid var(--line);padding-top:clamp(12px,2.4vh,24px)}
.tool-count{display:flex;flex:none;align-items:baseline;gap:8px;text-decoration:none}
.tool-count-number{font-size:clamp(32px,4.5vw,52px);font-weight:780;line-height:1;letter-spacing:-.055em}
.tool-count-label{max-width:11ch;color:var(--muted);font-size:14px;line-height:1.2}
.privacy{max-width:430px;margin:0;color:var(--muted);font-size:13px;line-height:1.45}
.privacy strong{color:var(--ink)}
.section{padding:38px 0;border-bottom:1px solid var(--line)}
.section-head{display:flex;align-items:baseline;justify-content:space-between;gap:20px;margin-bottom:8px}
.section-head h2{margin-bottom:0}
.section-head a{flex:none;color:var(--muted);font-size:14px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td{padding:14px 12px 14px 0;border-top:1px solid var(--line);vertical-align:middle}td:last-child{padding-right:0}
.board tr:first-child td{border-top:0}
.board td:nth-child(2){overflow-wrap:anywhere;font-weight:650}
.board a{text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:3px}
.board a:hover{text-decoration-color:var(--accent)}
.rank{width:2rem;color:var(--accent);font:700 14px/1.4 var(--mono)}
.count{text-align:right;font-family:var(--mono);font-weight:700}
.share{width:4em;text-align:right;color:var(--muted)}
.bar-cell{width:35%}
.bar{height:6px;border-radius:99px;background:var(--accent)}
.windows{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0 0 8px}
.windows a{display:inline-flex;align-items:center;min-height:44px;color:var(--muted);text-decoration:none;white-space:nowrap}
.windows a[aria-current]{color:var(--ink);font-weight:700;text-decoration:underline;text-decoration-color:var(--accent);text-underline-offset:6px}
.page-head{padding:56px 0 30px;border-bottom:1px solid var(--line)}
.page-head h1{margin-bottom:12px;font-size:clamp(36px,6vw,58px);line-height:1.02;overflow-wrap:anywhere}
.page-head h1 a{text-decoration:none}.page-head h1 a:hover{text-decoration:underline;text-decoration-color:var(--accent)}
.page-head .muted{max-width:700px;font-size:17px}
.project-summary{padding:30px 0;border-bottom:1px solid var(--line)}
.total{margin:22px 0 0;font-size:clamp(44px,10vw,88px);font-weight:780;line-height:.95;letter-spacing:-.06em}
.chart{display:block;width:100%;color:var(--muted)}
.empty{padding:18px 0;color:var(--muted)}
footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:28px 0 0;color:var(--muted);font-size:14px}
code{font-family:var(--mono)}
footer span{min-width:0}
.theme-link{display:inline-flex;flex:none;align-items:center;justify-content:center;width:44px;height:44px;color:var(--muted);text-decoration:none}
.theme-icon{width:19px;height:19px}
.theme-link.theme-when-dark{display:none}
@media (prefers-color-scheme:dark){
:root:not([data-theme]){color-scheme:dark;--paper:#14131A;--surface:#1B1A21;--ink:#F4F3EE;--muted:#A8A5B4;--line:#37343F;--accent:#9A82FF}
.theme-link.theme-when-light{display:none}
.theme-link.theme-when-dark{display:inline-flex}
}
@media (max-width:760px){
.site-shell{padding:0 18px 40px}
.home-shell{padding-bottom:0}
.site-nav{gap:12px}
.site-nav nav a{padding:0 7px}
.home-bottom{display:block}
.tool-count{margin-bottom:12px}
.privacy{max-width:none}
.section-head{display:block}.section-head a{display:inline-block;margin-top:6px}
.bar-cell{display:none}
}
@media (max-height:700px){
.home{gap:12px;padding:12px 0}
.home h1{font-size:clamp(36px,8vh,64px)}
.install-prompt{padding:10px;font-size:12px}
.home-bottom{padding-top:12px}
.privacy{font-size:12px}
}
@media (max-width:420px){
.site-nav{min-height:0;flex-wrap:wrap;row-gap:0;padding:10px 0}
.site-nav nav{flex:none;flex-basis:100%;margin-left:-7px}
.site-nav nav a{min-height:36px}
.site-nav nav .theme-link{margin-left:auto}
.home-shell .site-nav{min-height:56px;flex-wrap:nowrap;padding:0}
.home-shell .site-nav nav{flex:1;flex-basis:auto;margin-left:0;justify-content:flex-end}
.home-shell .site-nav nav a{min-height:44px;padding:0 6px;font-size:14px}
.home{gap:10px;padding:8px 0}
.home h1{font-size:clamp(34px,11vw,48px)}
.install-label{margin-bottom:6px;font-size:14px}
.install-prompt{padding:9px;font-size:11.5px;line-height:1.35}
.direct-install{margin-top:6px;font-size:12px}
.home-bottom{padding-top:10px}
.tool-count{margin-bottom:8px}
.tool-count-number{font-size:32px}
.tool-count-label{max-width:14ch;font-size:12px}
.privacy{font-size:12px;line-height:1.35}
}`;

function chartSvg(days) {
  const W = 720; const H = 110; const pad = 16;
  const max = Math.max(1, ...days.map(d => d.n));
  const bw = W / days.length;
  const bars = days.map((d, i) => {
    const h = Math.round(d.n / max * (H - pad));
    return `<rect x="${(i * bw).toFixed(1)}" y="${H - pad - h}" width="${(bw - 1.5).toFixed(1)}" height="${h}" fill="var(--accent)" rx="1"><title>${d.day}: ${d.n}</title></rect>`;
  }).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="prompts per day">${bars}`
    + `<text x="0" y="${H - 3}" font-size="10" fill="var(--muted)">${days[0].day}</text>`
    + `<text x="${W}" y="${H - 3}" font-size="10" fill="var(--muted)" text-anchor="end">${days[days.length - 1].day}</text></svg>`;
}

function shell(title, body, request, isHome = false) {
  const theme = themeMode(request);
  const url = new URL(request.url);
  const back = encodeURIComponent(url.pathname + url.search);
  const iconFor = next => next === 'dark'
    ? '<svg class="theme-icon theme-icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg>'
    : '<svg class="theme-icon theme-icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const linkFor = (next, className = '') => `<a class="theme-link${className}" href="/theme/${next}?back=${back}" aria-label="Switch to ${next} mode">${iconFor(next)}</a>`;
  const themeLinks = theme === 'system'
    ? linkFor('dark', ' theme-when-light') + linkFor('light', ' theme-when-dark')
    : linkFor(theme === 'dark' ? 'light' : 'dark');
  const themeAttr = theme === 'system' ? '' : ` data-theme="${theme}"`;
  const nav = `<header class="site-nav"><a class="brand" href="/">HMP</a><nav aria-label="Primary"><a href="/leaderboards/projects">Projects</a><a href="/leaderboards/users">Users</a><a href="/leaderboards/agents">Agents</a>${isHome ? '' : themeLinks}</nav></header>`;
  const footer = isHome ? '' : '<footer><span>Add yours: <code>npx how-many-prompts</code></span></footer>';
  return `<!doctype html><html lang="en"${themeAttr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Count the AI prompts behind public GitHub projects."><title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body><div class="site-shell${isHome ? ' home-shell' : ''}">${nav}<main>${body}</main>${footer}</div></body></html>`;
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

async function userLeaderboard(env, key) {
  const win = WINDOWS.get(key);
  const time = win.days ? 'AND c.day >= ?' : '';
  const stmt = env.DB.prepare(
    `SELECT c.user, u.id AS user_row, u.login, SUM(c.n) n
     FROM counts c
     JOIN projects p ON p.id = c.project
     LEFT JOIN users u ON u.id = c.user
     WHERE p.name IS NOT NULL ${time}
     GROUP BY c.user HAVING SUM(c.n) > 0
     ORDER BY n DESC, c.user ASC LIMIT 100`,
  );
  const { results } = await (win.days ? stmt.bind(cutoffFor(win.days)) : stmt).all();
  const missing = results.filter(r => r.user_row == null).slice(0, USER_LOOKUP_BATCH);
  if (!missing.length) return results;

  const resolved = new Map();
  await Promise.all(missing.map(async row => {
    const login = await resolveUserLogin(row.user, env);
    if (login) resolved.set(row.user, login);
  }));
  for (const row of results) {
    if (resolved.has(row.user)) row.login = resolved.get(row.user);
  }
  return results;
}

async function resolveUserLogin(user, env) {
  const match = user.match(PROJECT_RE);
  if (!match) return null;
  const headers = { 'User-Agent': 'how-many-prompts', Accept: 'application/vnd.github+json' };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  let res;
  try {
    res = await fetch(`https://api.github.com/user/${match[1]}`, { headers });
  } catch {
    return null;
  }
  if (res.status === 404) {
    await env.DB.prepare('INSERT OR IGNORE INTO users(id,login) VALUES (?,NULL)').bind(user).run();
    return null;
  }
  if (!res.ok) return null;
  const body = await res.json();
  if (!body.login) return null;
  await env.DB.prepare(
    'INSERT INTO users(id,login) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET login = excluded.login',
  ).bind(user, body.login).run();
  return body.login;
}

function projectHref(name) {
  return `/github/${String(name).split('/').map(encodeURIComponent).join('/')}`;
}

function renderRankedRows(rows, emptyMessage, renderName) {
  if (!rows.length) return `<p class="empty">${emptyMessage}</p>`;
  const body = rows.map((r, i) => `<tr><td class="rank">${i + 1}</td>`
    + `<td>${renderName(r)}</td>`
    + `<td class="count">${r.n.toLocaleString('en-US')}</td></tr>`).join('');
  return `<table class="board"><tbody>${body}</tbody></table>`;
}

function renderProjectRows(rows) {
  return renderRankedRows(rows, 'No public projects tracked yet.', r =>
    `<a href="${esc(projectHref(r.name))}">${esc(r.name)}</a>`,
  );
}

function renderAgentRows(rows) {
  return renderRankedRows(rows, 'No prompts counted yet.', r =>
    esc(AGENT_NAMES[r.agent] ?? r.agent),
  );
}

function renderUserRows(rows) {
  return renderRankedRows(rows, 'No prompts counted yet.', r => r.login
    ? `<a href="https://github.com/${encodeURIComponent(r.login)}">${esc(r.login)}</a>`
    : esc(r.user),
  );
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
  const users = url.pathname === '/leaderboards/users';
  const win = windowKey(url.searchParams.get('window') ?? '30d');
  const key = cacheKey(url, [['window', win], ['theme', themeMode(request)]]);
  const cached = await cache.match(key);
  if (cached) return cached;

  const rows = users
    ? await userLeaderboard(env, win)
    : agents ? await agentLeaderboard(env, win) : await projectLeaderboard(env, win);
  const title = users ? 'Users leaderboard' : agents ? 'Agents leaderboard' : 'Projects leaderboard';
  const note = users
    ? 'GitHub users ranked by counted prompts across tracked public repositories.'
    : agents
      ? 'Coding agents ranked by counted prompts across tracked public repositories.'
      : 'Public GitHub repositories ranked by counted prompts.';
  const board = users ? renderUserRows(rows) : agents ? renderAgentRows(rows) : renderProjectRows(rows);
  const body = `<section class="page-head"><h1>${title}</h1><p class="muted">${note}</p></section>`
    + `<section class="section">${windowNav(win)}${board}</section>`;
  const res = new Response(shell(title, body, request), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=120, s-maxage=120',
      Vary: 'Cookie',
      ...HTML_SECURITY_HEADERS,
    },
  });
  if (request.method === 'GET') ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function renderPage(proj, path, env, request) {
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
    return `<tr><td class="agent-name">${esc(AGENT_NAMES[r.agent] ?? r.agent)}</td>`
      + `<td class="count">${r.n.toLocaleString('en-US')}</td>`
      + `<td class="share">${pct}%</td>`
      + `<td class="bar-cell"><div class="bar" style="width:${pct}%"></div></td></tr>`;
  }).join('');
  const total = `${proj.total.toLocaleString('en-US')} ${proj.total === 1 ? 'prompt' : 'prompts'}`;
  const badgePath = `${path}.svg?v=${proj.total}`;
  const body = `<section class="page-head"><h1><a href="https://github.com/${esc(proj.name)}">${esc(proj.name)}</a></h1>`
    + `<p class="muted">${esc(proj.id)}</p></section>`
    + `<section class="project-summary">${badgeImg(badgePath, proj.total)}`
    + `<p class="total">${total}</p></section>`
    + `<section class="section"><h2>Last 90 days</h2>${chartSvg(days)}</section>`
    + `<section class="section"><h2>By agent</h2><table class="split"><tbody>${rows}</tbody></table></section>`;
  return shell(`${proj.name}: ${total}`, body, request);
}

function renderUntracked(rest, path, request) {
  const body = `<section class="page-head"><h1>${esc(rest)}</h1></section>`
    + `<section class="section">${badgeImg(path + '.svg', null)}`
    + `<p>${esc(rest)} isn't tracked yet.</p>`
    + `<p>Type a prompt in a supported coding agent, then refresh this page. Private and non-GitHub repositories are not counted.</p></section>`;
  return shell(`${rest} isn't tracked yet`, body, request);
}

async function getPage(url, env, request) {
  const m = url.pathname.match(/^\/github\/([^/]+\/[^/]+)$/);
  if (!m) return new Response('not found', { status: 404 });

  const proj = await resolveProject(m[1], env);
  const tracked = proj && proj.total > 0;
  const html = tracked
    ? await renderPage(proj, url.pathname, env, request)
    : renderUntracked(m[1], url.pathname, request);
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
  const rows = await env.DB.prepare('SELECT user, n FROM ingest_usage WHERE day = ? AND user IN (?,?)')
    .bind(day, user, GLOBAL_USAGE_USER).all();
  return rows.results.some(row => row.user === GLOBAL_USAGE_USER
    ? row.n >= GLOBAL_DAILY_EVENT_LIMIT
    : row.n >= USER_DAILY_EVENT_LIMIT);
}

async function reserveEvents(user, day, amount, env) {
  if (!amount) return true;
  const sql = 'INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?) ON CONFLICT(user,day) DO UPDATE SET n = n + excluded.n WHERE ingest_usage.n + excluded.n <= ?';
  const [userResult, globalResult] = await env.DB.batch([
    env.DB.prepare(sql).bind(user, day, amount, USER_DAILY_EVENT_LIMIT),
    env.DB.prepare(sql).bind(GLOBAL_USAGE_USER, day, amount, GLOBAL_DAILY_EVENT_LIMIT),
  ]);
  const userOk = userResult.meta.changes === 1;
  const globalOk = globalResult.meta.changes === 1;
  if (userOk && globalOk) return true;
  const refundSql = 'UPDATE ingest_usage SET n = MAX(0, n - ?) WHERE user = ? AND day = ?';
  const refunds = [];
  if (userOk) refunds.push(env.DB.prepare(refundSql).bind(amount, user, day));
  if (globalOk) refunds.push(env.DB.prepare(refundSql).bind(amount, GLOBAL_USAGE_USER, day));
  if (refunds.length) {
    refunds.push(env.DB.prepare('DELETE FROM ingest_usage WHERE day = ? AND user IN (?,?) AND n = 0')
      .bind(day, user, GLOBAL_USAGE_USER));
    await env.DB.batch(refunds);
  }
  return false;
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
  const writes = [
    env.DB.prepare(
      'INSERT INTO tokens(hash,user,checked_at) VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET user = excluded.user, checked_at = excluded.checked_at',
    ).bind(hash, user, now),
  ];
  if (me.login) {
    writes.push(env.DB.prepare(
      'INSERT INTO users(id,login) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET login = excluded.login',
    ).bind(user, me.login));
  }
  await env.DB.batch(writes);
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
