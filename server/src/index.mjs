import { countBadge } from '../../shared/badge.mjs';

const AGENTS = new Set(['claude-code', 'codex', 'cursor', 'devin', 'gemini']);
const DAY_MS = 24 * 3600 * 1000;
const PROJECT_RE = /^github:([1-9]\d{0,17})$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const TURN_RE = /^[0-9a-f]{64}$/;
const EVENT_KEYS = ['project', 'agent', 'turn_id', 'ts'];
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_EVENT_BODY = 100_000;
const MAX_PROJECTS_PER_BATCH = 5;
const USER_DAILY_EVENT_LIMIT = 2000;
const GLOBAL_DAILY_EVENT_LIMIT = 250_000;
const GLOBAL_USAGE_USER = '*';
const SEEN_RETENTION_MS = 90 * DAY_MS;
const MAX_EVENT_AGE_MS = SEEN_RETENTION_MS - DAY_MS;
const SEEN_PRUNE_BATCH = 1000;
const SEEN_PRUNE_MAX_BATCHES = 100;
const CACHE_RETENTION_MS = DAY_MS;
const INVALID_TOKEN_CACHE_MS = 30 * 60 * 1000;
const INSTALL_PROMPT = 'Install how-many-prompts in this repository. Run `npx -y how-many-prompts` in the repo root and follow what it prints. If it shows a sign-in URL and code, show them to me and wait for me to finish signing in. When it prints a README badge snippet, add it as the README banner: on its own line directly below the main project title and before the description.';
const COPY_SCRIPT = "{const b=document.getElementById('copy-prompt'),p=document.getElementById('install-prompt'),s=document.getElementById('copy-status');let t;b.hidden=false;b.addEventListener('click',async()=>{clearTimeout(t);delete b.dataset.copied;s.textContent='';try{await navigator.clipboard.writeText(p.textContent);b.dataset.copied='';s.textContent='Prompt copied.';t=setTimeout(()=>{delete b.dataset.copied;s.textContent=''},1500)}catch{p.focus();const r=document.createRange();r.selectNodeContents(p);const selection=window.getSelection();selection?.removeAllRanges();selection?.addRange(r);s.textContent='Copy unavailable. Select and copy the prompt.'}})}";
const SITE_URL = 'https://howmanyprompts.dev';
const SITE_NAME = 'how many prompts?';
const SITE_DESCRIPTION = 'how many prompts? adds a README badge that counts the AI prompts behind your public GitHub repo. Works with Claude Code, Codex, Cursor, Devin, and Gemini CLI. Prompt text never leaves your computer.';
const HOME_TITLE = 'how many prompts? Count the AI prompts behind your GitHub repo';
const HOME_JSON_LD = {
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'WebSite', name: SITE_NAME, alternateName: ['how many prompts', 'howmanyprompts', 'hmp'], url: `${SITE_URL}/` },
    {
      '@type': 'SoftwareApplication',
      name: SITE_NAME,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'macOS, Linux, Windows',
      description: SITE_DESCRIPTION,
      url: `${SITE_URL}/`,
      downloadUrl: 'https://www.npmjs.com/package/how-many-prompts',
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    },
  ],
};

const TRANSPORT_SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
};
const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  ...TRANSPORT_SECURITY_HEADERS,
};
const HTML_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()',
  'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-xP2r7Tpew6UGVIfvbskMd6yUSLvtn9tRQTRDg0KVZ5w='; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const SVG_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'",
};
const JSON_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  ...TRANSPORT_SECURITY_HEADERS,
};

const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#6E44FF"/><path fill="#fff" d="M9 7h14a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-9l-6 4v-4a3 3 0 0 1-2-3V10a3 3 0 0 1 3-3Z"/><path d="m13 12 4 3-4 3" fill="none" stroke="#4A2AA8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const BADGE_STYLES = new Set(['flat', 'flat-square', 'for-the-badge']);

function cacheKey(url, params = []) {
  const key = new URL(url);
  key.search = '';
  for (const [name, value] of params) {
    if (value != null) key.searchParams.set(name, value);
  }
  return key.toString();
}

function cacheControl(browserSeconds, edgeSeconds = browserSeconds) {
  return `public, max-age=${browserSeconds}, s-maxage=${edgeSeconds}`;
}

function cachedResponse(cached, control) {
  const res = new Response(cached.body, cached);
  res.headers.set('Cache-Control', control);
  return res;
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
  const local = back.startsWith('/') && !back.startsWith('//') && new URL(back, url).origin === url.origin;
  const target = local ? back : '/';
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
    env.DB.prepare('DELETE FROM tokens WHERE (valid = 1 AND checked_at < ?) OR (valid = 0 AND checked_at < ?)')
      .bind(now - CACHE_RETENTION_MS, now - INVALID_TOKEN_CACHE_MS),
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

const REVALIDATE_BATCH = 100;

// Clearing name/name_lc hides a project: leaderboards, sitemap, project pages,
// and badges all gate on a public name. The name is restored automatically when
// GitHub reports the repository public again (ingest upsert or repo lookup).
export async function revalidateProjects(env) {
  const { results: rows } = await env.DB.prepare(
    'SELECT id FROM projects WHERE name IS NOT NULL ORDER BY RANDOM() LIMIT ?',
  ).bind(REVALIDATE_BATCH).all();
  for (const row of rows) {
    const id = row.id.match(PROJECT_RE)?.[1];
    if (!id) continue;
    let res;
    try {
      const headers = { 'User-Agent': 'how-many-prompts', Accept: 'application/vnd.github+json' };
      if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
      res = await fetch(`https://api.github.com/repositories/${id}`, { headers });
    } catch {
      continue;
    }
    if (res.status === 404) {
      await hideProject(env, row.id);
    } else if (res.ok) {
      const body = await res.json();
      if (body.private) {
        await hideProject(env, row.id);
      } else if (body.full_name) {
        await env.DB.prepare('UPDATE projects SET name = ?, name_lc = ? WHERE id = ?')
          .bind(body.full_name, `github:${body.full_name.toLowerCase()}`, row.id).run();
      }
    }
  }
}

function hideProject(env, id) {
  return env.DB.prepare('UPDATE projects SET name = NULL, name_lc = NULL WHERE id = ?').bind(id).run();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const head = request.method === 'HEAD';
    if (request.method === 'GET' || head) {
      let res;
      if (url.pathname === '/theme/dark' || url.pathname === '/theme/light') res = themeRedirect(request);
      else if (url.pathname === '/favicon.svg') res = new Response(FAVICON, {
        headers: { ...SVG_SECURITY_HEADERS, 'Content-Type': 'image/svg+xml', 'Cache-Control': cacheControl(86400) },
      });
      else if (url.pathname === '/robots.txt') res = getRobots(url);
      else if (url.pathname === '/sitemap.xml') res = await getSitemap(env);
      else if (url.pathname === '/') res = await getHome(request, env, ctx);
      else if (url.pathname === '/privacy') res = await getPrivacy(request, env, ctx);
      else if (url.pathname === '/leaderboards') {
        const target = new URL('/leaderboards/projects', url);
        target.search = url.search;
        res = Response.redirect(target.toString(), 308);
      } else if (url.pathname === '/leaderboards/projects' || url.pathname === '/leaderboards/agents') {
        res = await getLeaderboard(url, request, env, ctx);
      } else if (url.pathname.endsWith('.svg')) res = await getBadge(url, request, env, ctx);
      else res = await getPage(url, env, request, ctx);
      return head ? new Response(null, { status: res.status, headers: res.headers }) : res;
    }
    if (request.method === 'POST' && url.pathname === '/api/events') {
      return postEvents(request, env);
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([pruneStorage(env, Date.now()), revalidateProjects(env)]));
  },
};

async function getHome(request, env, ctx) {
  const cache = caches.default;
  const control = cacheControl(300);
  const key = cacheKey(new URL(request.url), [
    ['theme', themeMode(request)],
    ['version', env.CF_VERSION_METADATA?.id ?? 'local'],
  ]);
  const cached = await cache.match(key);
  if (cached) return cachedResponse(cached, control);

  const homeProject = await env.DB.prepare('SELECT total FROM projects WHERE name_lc = ?')
    .bind('github:albinshr/how-many-prompts').first();
  const homeCount = homeProject?.total > 0 ? homeProject.total : null;
  const badgePath = `/github/albinshr/how-many-prompts.svg?v=${homeCount ?? 0}`;
  const body = `<section class="home" tabindex="0" aria-labelledby="home-title"><h1 id="home-title">how many prompts?</h1>`
    + `<p class="muted">Count the AI prompts behind your public repository.</p>`
    + `<div class="install"><p class="install-label">Paste this prompt into your coding agent</p><div class="install-box"><pre class="install-prompt" id="install-prompt" tabindex="0" aria-label="Installation prompt">${esc(INSTALL_PROMPT)}</pre><button class="copy-btn" id="copy-prompt" type="button" aria-label="Copy prompt" hidden><svg class="icon-copy" viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3a2 2 0 0 0-2-2H3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg><svg class="icon-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m2.5 8.5 3.5 3.5 7-8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div><span class="copy-status" id="copy-status" role="status"></span><script>${COPY_SCRIPT}</script><p class="direct-install">or run <code>npx -y how-many-prompts</code> in your repository</p><p class="direct-install">Sign in with GitHub, then add the badge once. Keep prompting to update it.</p><p class="direct-install">Claude Code, Codex, Cursor, Devin, and Gemini CLI. Node 24.22.2+ with OpenSSL 3.5+ required.</p></div>`
    + `<div class="home-bottom"><div class="widget-demo"><p class="widget-label">The badge it adds to your README</p><a class="tool-proof" href="/github/albinshr/how-many-prompts">${badgeImg(badgePath, homeCount)}</a></div>`
    + `<div class="privacy"><p><strong>Your prompts stay on your computer.</strong> hmp uploads that a prompt happened, never what it said. <a href="/privacy">Details</a>.</p><dl class="data-facts"><div><dt>Never uploaded</dt><dd>Prompt text, code, or files.</dd></div><div><dt>Published counts</dt><dd>A count per public repository id and name, agent, and UTC day. Counts have no user identity.</dd></div><div><dt>Deleted automatically</dt><dd>Turn ID hashes, never hashes of prompt text, after 90 days. Your numeric GitHub user id, SHA-512 token hash, and push-access check after 24 hours, or 30 minutes for an invalid token. Rate-limit counts after the UTC day ends.</dd></div></dl></div></div></section>`;
  const res = new Response(shell(HOME_TITLE, body, request, true, '/', { path: '/', jsonLd: HOME_JSON_LD }), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': control,
      Vary: 'Cookie',
      ...HTML_SECURITY_HEADERS,
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

function getRobots(url) {
  const body = url.hostname === new URL(SITE_URL).hostname
    ? `User-agent: *\nAllow: /\nDisallow: /theme/\nDisallow: /api/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`
    : 'User-agent: *\nDisallow: /\n';
  return new Response(body, {
    headers: { ...BASE_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': cacheControl(3600) },
  });
}

async function getSitemap(env) {
  const { results } = await env.DB.prepare(
    'SELECT name, updated_at FROM projects WHERE total > 0 AND name IS NOT NULL ORDER BY total DESC, name_lc ASC LIMIT 5000',
  ).all();
  const entry = (path, updatedAt) => `<url><loc>${esc(SITE_URL + path)}</loc>`
    + (updatedAt ? `<lastmod>${new Date(updatedAt).toISOString().slice(0, 10)}</lastmod>` : '') + '</url>';
  const urls = ['/', '/leaderboards/projects', '/leaderboards/agents', '/privacy'].map(path => entry(path))
    .concat(results.map(r => entry(`/github/${String(r.name).split('/').map(encodeURIComponent).join('/')}`, r.updated_at)));
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`;
  return new Response(xml, {
    headers: { ...BASE_SECURITY_HEADERS, 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': cacheControl(3600) },
  });
}

async function getPrivacy(request, env, ctx) {
  const cache = caches.default;
  const control = cacheControl(3600);
  const key = cacheKey(new URL(request.url), [
    ['theme', themeMode(request)],
    ['version', env.CF_VERSION_METADATA?.id ?? 'local'],
  ]);
  const cached = await cache.match(key);
  if (cached) return cachedResponse(cached, control);

  const body = `<section class="privacy-page" aria-labelledby="privacy-title"><header class="privacy-head"><h1 id="privacy-title">Privacy</h1><p class="muted">Last updated: 8 December 2026</p></header>`
    + '<h2>What is uploaded</h2>'
    + '<p>Prompt text is never uploaded. Code and file contents stay local. The CLI reads hook or transcript data only to detect that a user prompt happened. It uploads the agent name, public GitHub repository id, event timestamp, and a one-way SHA-256 turn hash. Counts are stored by UTC day, not exact event time.</p>'
    + '<p>Your GitHub bearer token is sent over HTTPS when events upload. The server uses it in memory to verify your GitHub user id and push access. It never stores the raw token.</p>'
    + '<h2>What the server stores</h2>'
    + '<ul><li>Aggregate counts by project, UTC day, and agent. These rows do not include user identity and are kept while the service operates.</li>'
    + '<li>Public repository ids, names, totals, and update times, so badges, project pages, and leaderboards can work.</li>'
    + '<li>Turn dedupe hashes for 90 days. Receipt times are stored with them. They are hashes of turn identifiers, not prompt text.</li>'
    + '<li>A SHA-512 token hash mapped to your numeric GitHub user id, plus validity and check time. Valid identity cache rows expire after 24 hours. Invalid-token marker rows expire after 30 minutes; hourly cleanup deletes expired rows.</li>'
    + '<li>Push-access results linked to your numeric GitHub user id and the repository id, plus check time. These rows expire after 24 hours.</li>'
    + '<li>Rate-limit usage linked to your numeric GitHub user id for the current UTC day.</li></ul>'
    + '<h2>What stays on your computer</h2>'
    + '<p>The queue can contain the agent, turn hash, timestamp, and local working directory until upload succeeds. The local project cache can contain the repository remote, public repository id and name, and lookup time. Other local files can contain the server override and ignored-repository list. The GitHub token is stored in macOS Keychain, Linux Secret Service, Windows DPAPI, or the explicitly opted-in owner-only Linux fallback file. Run <code>hmp logout</code> before deleting the <code>~/.how-many-prompts</code> folder.</p>'
    + '<h2>Cookies and analytics</h2>'
    + '<p>The only hmp cookie is an optional theme preference, which lasts one year. The service has no analytics pipeline, advertising tracker, sale of personal data, or prompt-content profiling.</p>'
    + '<h2>Cryptography</h2>'
    + '<p>Token cache fingerprints use SHA-512. Hashing does not add entropy to a token or hide a numeric user id. Turn hashes use SHA-256 to keep retry and backfill deduplication stable. Hashes can be checked against guessed inputs. We do not claim end-to-end post-quantum protection. HTTPS protection depends on the TLS algorithms negotiated by the CLI, Cloudflare, and GitHub.</p>'
    + '<h2>Service providers</h2>'
    + '<p>Cloudflare hosts the Worker, database, logs, and edge network. GitHub receives API requests needed to verify identity, repository existence, and push access. npm distributes the CLI. These providers process data under their own privacy policies.</p>'
    + '<h2>Legal rights</h2>'
    + '<p>Where data-protection law applies, hmp relies on legitimate interests in operating and securing the service. Depending on your location, you may have rights to access, correct, delete, restrict, object to, or export personal data, and the right to complain to your local data-protection authority. Most server-side identity data expires after 24 hours and is then deleted by hourly cleanup. Do not send a GitHub token or prompt text when making a request.</p>'
    + '<h2>Contact and control</h2>'
    + '<p>Use <code>hmp ignore</code> in a repository to stop counting it, <code>hmp uninstall</code> to remove hooks, and <code>hmp logout</code> to remove the local token. These commands do not remove counts already published. For privacy or security requests, open a private advisory at <a href="https://github.com/albinshr/how-many-prompts/security/advisories/new">GitHub Security Advisories</a>.</p></section>';
  const res = new Response(shell('Privacy | how many prompts?', body, request, false, '/privacy', {
    path: '/privacy',
    description: 'What how many prompts? uploads, stores, and deletes. Prompt text, code, and files never leave your computer.',
  }), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': control,
      Vary: 'Cookie',
      ...HTML_SECURITY_HEADERS,
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---- Project resolution (shared by badge and page) -------------------------

// -> {id, name, total} or null when the project is unknown to us and GitHub.
function plausibleRepoPath(rest) {
  const [owner, repo] = rest.split('/');
  return GITHUB_OWNER_RE.test(owner) && GITHUB_REPO_RE.test(repo) && repo !== '.' && repo !== '..';
}

async function resolveProject(rest, env) {
  const nameLc = `github:${rest.toLowerCase()}`;
  const row = await env.DB.prepare('SELECT id, name, total FROM projects WHERE name_lc = ?')
    .bind(nameLc).first();
  if (row) return row;
  if (!plausibleRepoPath(rest)) return null;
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
  const control = cacheControl(60);
  const key = cacheKey(url, [['style', BADGE_STYLES.has(style) ? style : null]]);
  const cached = await cache.match(key);
  if (cached) return cachedResponse(cached, control);

  const proj = await resolveProject(m[1], env);
  const svg = countBadge(proj?.total > 0 ? proj.total : null, style);
  const res = new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': control,
      ...SVG_SECURITY_HEADERS,
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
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

function badgeImg(src, count, alt = 'prompt count badge') {
  const [, width, height] = countBadge(count).match(/width="([\d.]+)" height="(\d+)"/);
  return `<img class="badge" src="${esc(src)}" width="${Math.ceil(Number(width))}" height="${height}" alt="${esc(alt)}">`;
}

const PAGE_CSS = `
@property --paper{syntax:"<color>";inherits:true;initial-value:#FAFAF8}
@property --surface{syntax:"<color>";inherits:true;initial-value:#fff}
@property --ink{syntax:"<color>";inherits:true;initial-value:#1E2028}
@property --muted{syntax:"<color>";inherits:true;initial-value:#626575}
@property --line{syntax:"<color>";inherits:true;initial-value:#E5E3DE}
@property --accent{syntax:"<color>";inherits:true;initial-value:#6E44FF}
:root{color-scheme:light;--paper:#FAFAF8;--surface:#fff;--ink:#1E2028;--muted:#626575;--line:#E5E3DE;--accent:#6E44FF;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--dur-fast:120ms;--ease-out:cubic-bezier(.16,1,.3,1)}
:root[data-theme="dark"]{color-scheme:dark;--paper:#14131A;--surface:#1B1A21;--ink:#F4F3EE;--muted:#A8A5B4;--line:#37343F;--accent:#9A82FF}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit;text-decoration-color:var(--accent);text-underline-offset:3px;transition:color var(--dur-fast) var(--ease-out),text-decoration-color var(--dur-fast) var(--ease-out)}
a:hover{color:var(--accent)}
a:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
p{margin:0}
h1,h2{margin:0;letter-spacing:-.04em;line-height:1}
h2{font-size:20px}
code{font-family:var(--mono)}
.site-shell{width:min(1060px,100%);min-height:100vh;min-height:100svh;margin:0 auto;padding:0 24px 24px;display:flex;flex-direction:column}
.site-shell>main{flex:1;min-height:0;display:flex;flex-direction:column}
.home-shell{padding-bottom:0}
.site-nav{min-height:64px;display:flex;align-items:center;justify-content:space-between;gap:20px;border-bottom:1px solid var(--line)}
.brand{font-weight:750;text-decoration:none;white-space:nowrap}
.site-nav nav{flex:1;display:flex;align-items:center;gap:4px}
.site-nav nav .theme-link{margin-left:auto}
.site-nav nav a{display:inline-flex;align-items:center;min-height:40px;padding:0 10px;color:var(--muted);text-decoration:none;transition:color var(--dur-fast) var(--ease-out),transform 90ms var(--ease-out)}
.site-nav nav a:hover{color:var(--ink)}
.site-nav nav a:active{transform:scale(.96)}
.site-nav nav a[aria-current]{color:var(--ink);font-weight:650;text-decoration:underline;text-decoration-color:var(--accent);text-underline-offset:6px}
.muted{color:var(--muted)}
.badge{display:block;width:150px;max-width:100%;height:auto;transition:transform 160ms var(--ease-out)}
a:hover .badge{transform:scale(1.03)}
.home{width:min(760px,100%);max-height:calc(100svh - 64px);margin:auto;padding:clamp(12px,3vh,32px) 0;display:flex;flex-direction:column;justify-content:safe center;gap:clamp(14px,2.6vh,28px);overflow:auto}
.home>*{flex:none}
.home:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.home h1{font-size:clamp(42px,8vw,80px);line-height:.95;letter-spacing:-.065em}
.install-label{margin:0 0 8px;font-weight:650}
.install-box{position:relative}
.install-prompt{margin:0;padding:clamp(12px,2vw,16px);padding-right:44px;border:1px solid var(--line);border-radius:8px;background:var(--surface);font:clamp(12px,1.4vw,14px)/1.45 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;user-select:all}
.copy-btn{position:absolute;top:8px;right:8px;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--muted);cursor:pointer;transition:color var(--dur-fast) var(--ease-out),border-color var(--dur-fast) var(--ease-out)}
.copy-btn[hidden]{display:none}
.copy-status{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.copy-btn:hover{color:var(--accent);border-color:var(--accent)}
.copy-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.copy-btn svg{width:16px;height:16px}
.copy-btn .icon-check{display:none;color:var(--accent)}
.copy-btn[data-copied] .icon-check{display:block}
.copy-btn[data-copied] .icon-copy{display:none}
.direct-install{margin:8px 0 0;color:var(--muted);font-size:14px}
.home-bottom{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;border-top:1px solid var(--line);padding-top:clamp(12px,2.4vh,24px)}
.widget-label{margin:0 0 8px;color:var(--muted);font-size:14px}
.tool-proof{display:flex;flex:none;flex-direction:column;align-items:flex-start;gap:10px;text-decoration:none}
.tool-proof .badge{width:auto}
.privacy{max-width:430px;margin:0;color:var(--muted);font-size:13px;line-height:1.45}
.privacy strong{color:var(--ink)}
.data-facts{margin:8px 0 0}
.data-facts div{margin-top:6px}
.data-facts div:first-child{margin-top:0}
.data-facts dt{display:inline;color:var(--ink);font-weight:650}
.data-facts dt::after{content:': '}
.data-facts dd{display:inline;margin:0}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td{padding:8px 12px 8px 0;border-top:1px solid var(--line);vertical-align:middle}td:last-child{padding-right:0}
tbody tr{transition:background-color var(--dur-fast) var(--ease-out)}
.board tbody tr:hover,.split tbody tr:hover{background:var(--surface)}
.board tr:first-child td,.split tr:first-child td{border-top:0}
.board td:nth-child(2),.split td:first-child{overflow-wrap:anywhere;font-weight:650}
.board a,.split a{text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:3px}
.board a:hover,.split a:hover{text-decoration-color:var(--accent)}
.rank{width:2rem;color:var(--accent);font:700 14px/1.4 var(--mono)}
.count{width:6em;text-align:right;font-family:var(--mono);font-weight:700;white-space:nowrap}
.share{width:4em;text-align:right;color:var(--muted);font-family:var(--mono);white-space:nowrap}
.board-page{flex:1;min-height:0;display:flex;flex-direction:column;padding:clamp(14px,3vh,30px) 0 16px}
.board-head{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;padding-bottom:14px;border-bottom:1px solid var(--line)}
.board-title h1{font-size:clamp(30px,4vw,48px);line-height:1.02}
.board-title p{margin-top:6px;font-size:14px}
.board-tools{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px 20px}
.windows{display:flex;flex-wrap:wrap;gap:4px 12px}
.windows a{display:inline-flex;align-items:center;min-height:38px;color:var(--muted);text-decoration:none;white-space:nowrap;transition:color var(--dur-fast) var(--ease-out),transform 90ms var(--ease-out)}
.windows a:active{transform:scale(.96)}
.windows a[aria-current]{color:var(--ink);font-weight:700;text-decoration:underline;text-decoration-color:var(--accent);text-underline-offset:6px}
.site-nav{view-transition-name:site-nav}
.site-nav nav a[aria-current]{view-transition-name:nav-current}
.theme-link{view-transition-name:theme-toggle}
.board-title h1{view-transition-name:board-title}
.windows{view-transition-name:board-windows}
.windows a[aria-current]{view-transition-name:window-current}
.project-search{display:flex;gap:8px}
.project-search input{width:210px;min-width:0;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink);font:inherit;transition:border-color var(--dur-fast) var(--ease-out)}
.project-search button{padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink);font:inherit;cursor:pointer;transition:border-color var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out),transform 90ms var(--ease-out)}
.project-search button:active{transform:scale(.98)}
.project-search input:focus-visible,.project-search button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.project-search button:hover{border-color:var(--accent);color:var(--accent)}
.empty{padding:18px 0;color:var(--muted)}
.board-scroll,.breakdown-scroll{overflow:auto;overscroll-behavior:contain}
.board-scroll:focus-visible,.breakdown-scroll:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.project-detail{width:min(760px,100%);max-height:calc(100svh - 88px);min-height:0;margin:auto;display:flex;flex-direction:column;padding:clamp(20px,5vh,56px) 0;gap:clamp(24px,5vh,48px);overflow:auto}
.project-top{flex:none;text-align:center}
.project-top h1{font-size:clamp(30px,4.8vw,52px);line-height:1.1;overflow-wrap:anywhere;text-wrap:balance}
.project-top h1 a{text-decoration:none}.project-top h1 a:hover{text-decoration:underline;text-decoration-color:var(--accent)}
.project-widgets{display:flex;justify-content:center;margin-top:24px}
.board-scroll{flex:1;min-height:0}
.breakdowns{width:min(440px,100%);min-height:80px;margin:0 auto;display:flex;flex-direction:column}
.breakdown{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;border-top:1px solid var(--line);padding-top:20px}
.breakdown h2{flex:none;margin-bottom:12px;font-size:16px;letter-spacing:-.02em}
.breakdown-scroll{flex:1;min-height:0}
.project-detail .split td{padding-top:12px;padding-bottom:12px}
.install-prompt:focus-visible,.project-detail:focus-visible,.untracked:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.untracked{width:min(560px,100%);max-height:calc(100svh - 88px);margin:auto;padding:20px 0;overflow:auto}
.privacy-page{width:min(680px,100%);margin:0 auto;padding:clamp(20px,4vh,40px) 0 56px}
.privacy-head{padding-bottom:16px;margin-bottom:8px;border-bottom:1px solid var(--line)}
.privacy-page h1{margin-bottom:10px;font-size:clamp(34px,6vw,58px);line-height:1.02}
.privacy-page h2{margin-top:28px;font-size:19px}
.privacy-page p,.privacy-page ul{margin-top:10px;color:var(--muted);line-height:1.6}
.privacy-page ul{padding-left:22px}
.privacy-page li+li{margin-top:6px}
.privacy-page strong{color:var(--ink)}
.untracked h1{margin-bottom:22px;font-size:clamp(34px,6vw,58px);line-height:1.02;overflow-wrap:anywhere}
.untracked .badge{margin-bottom:22px}
.untracked p{margin-top:12px;color:var(--muted)}
.untracked p strong{color:var(--ink)}
.theme-link{display:inline-flex;flex:none;align-items:center;justify-content:center;width:40px;height:40px;color:var(--muted);text-decoration:none;transition:color var(--dur-fast) var(--ease-out)}
.theme-icon{width:19px;height:19px}
.theme-link.theme-when-dark{display:none}
@media (prefers-color-scheme:dark){
:root:not([data-theme]){color-scheme:dark;--paper:#14131A;--surface:#1B1A21;--ink:#F4F3EE;--muted:#A8A5B4;--line:#37343F;--accent:#9A82FF}
.theme-link.theme-when-light{display:none}
.theme-link.theme-when-dark{display:inline-flex}
}
@media (prefers-reduced-motion:no-preference){
@view-transition{navigation:auto}
:root{transition:--paper 320ms cubic-bezier(.45,0,.35,1),--surface 320ms cubic-bezier(.45,0,.35,1),--ink 320ms cubic-bezier(.45,0,.35,1),--muted 320ms cubic-bezier(.45,0,.35,1),--line 320ms cubic-bezier(.45,0,.35,1),--accent 320ms cubic-bezier(.45,0,.35,1)}
::view-transition-old(root){animation:140ms ease-in both vt-fade-out}
::view-transition-new(root){animation:260ms ease-out 60ms both vt-fade-in}
::view-transition-group(*){animation-duration:280ms;animation-timing-function:cubic-bezier(.45,0,.35,1)}
@keyframes vt-fade-out{to{opacity:0}}
@keyframes vt-fade-in{from{opacity:0}}
}
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{transition-duration:.01ms!important}
}
@media (max-width:760px){
.site-shell{padding:0 18px 18px}
.home-shell{padding-bottom:0}
.site-nav{gap:12px}
.site-nav nav a{padding:0 7px}
.home-bottom{display:block}
.tool-proof{margin-bottom:12px}
.privacy{max-width:none}
.board-head{display:block}
.board-tools{justify-content:flex-start;margin-top:10px}
.project-search{flex:1}
.project-search input{width:auto;flex:1}
}
@media (max-height:700px){
.site-nav{min-height:54px}
.home{gap:12px;padding:10px 0}
.home h1{font-size:clamp(34px,8vh,60px)}
.install-prompt{padding:10px;font-size:12px}
.home-bottom{padding-top:12px}
.privacy{font-size:12px}
.board-page,.project-detail{padding-top:12px}
.project-detail{gap:24px}
.project-widgets{margin-top:16px}
td{padding-top:8px;padding-bottom:8px}
}
@media (max-width:420px){
.site-nav{min-height:56px}
.site-nav nav a{min-height:40px;padding:0 6px;font-size:14px}
.home{gap:10px;padding:8px 0}
.home h1{font-size:clamp(34px,11vw,48px)}
.install-label{margin-bottom:6px;font-size:14px}
.install-prompt{padding:9px;font-size:11.5px;line-height:1.35}
.direct-install{margin-top:6px;font-size:12px}
.home-bottom{padding-top:10px}
.tool-proof{margin-bottom:8px}
.widget-label{font-size:12px}
.privacy{font-size:12px;line-height:1.35}
.project-widgets{align-items:center;gap:12px}
.project-widgets .badge{width:136px}
.project-top h1,.board-title h1{font-size:30px}
.windows a{min-height:32px}
}`;


function seoHead(title, { description = SITE_DESCRIPTION, path = null, noindex = false, jsonLd = null }) {
  const url = path ? SITE_URL + path : null;
  return `<meta name="description" content="${esc(description)}">`
    + (noindex ? '<meta name="robots" content="noindex">' : '')
    + (url ? `<link rel="canonical" href="${esc(url)}"><meta property="og:url" content="${esc(url)}">` : '')
    + `<meta property="og:type" content="website"><meta property="og:site_name" content="${SITE_NAME}">`
    + `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}">`
    + '<meta name="twitter:card" content="summary">'
    + (jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>` : '');
}

function shell(title, body, request, isHome = false, backTarget = null, seo = {}) {
  const theme = themeMode(request);
  const url = new URL(request.url);
  const back = encodeURIComponent(backTarget ?? url.pathname + url.search);
  const iconFor = next => next === 'dark'
    ? '<svg class="theme-icon theme-icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg>'
    : '<svg class="theme-icon theme-icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const linkFor = (next, className = '') => `<a class="theme-link${className}" href="/theme/${next}?back=${back}" aria-label="Switch to ${next} mode">${iconFor(next)}</a>`;
  const themeLinks = theme === 'system'
    ? linkFor('dark', ' theme-when-light') + linkFor('light', ' theme-when-dark')
    : linkFor(theme === 'dark' ? 'light' : 'dark');
  const themeAttr = theme === 'system' ? '' : ` data-theme="${theme}"`;
  const navLink = (path, label) => `<a href="${path}"${url.pathname === path ? ' aria-current="page"' : ''}>${label}</a>`;
  const nav = `<header class="site-nav"><a class="brand" href="/">HMP</a><nav aria-label="Primary">${navLink('/leaderboards/projects', 'Projects')}${navLink('/leaderboards/agents', 'Agents')}${themeLinks}</nav></header>`;
  return `<!doctype html><html lang="en"${themeAttr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">${seoHead(title, seo)}<title>${esc(title)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>${PAGE_CSS}</style></head><body><div class="site-shell${isHome ? ' home-shell' : ''}">${nav}<main>${body}</main></div></body></html>`;
}


// ---- Leaderboards ----------------------------------------------------------

const WINDOWS = new Map([
  ['today', { label: 'today', days: 1 }],
  ['week', { label: 'this week', days: 7 }],
  ['month', { label: 'this month', days: 30 }],
  ['all', { label: 'all time', days: null }],
]);

const WINDOW_ALIASES = new Map([
  ['7d', 'week'],
  ['30d', 'month'],
]);

function windowKey(value) {
  const key = WINDOW_ALIASES.get(value) ?? value;
  return WINDOWS.has(key) ? key : 'today';
}

function cutoffFor(days) {
  return new Date(Date.now() - (days - 1) * DAY_MS).toISOString().slice(0, 10);
}

function leaderboardQuery(value) {
  return (value ?? '').trim().slice(0, 100);
}

function projectSearchPattern(query) {
  return `%${query.toLowerCase().replace(/[!%_]/g, char => `!${char}`)}%`;
}

async function projectLeaderboard(env, key, query = '') {
  const win = WINDOWS.get(key);
  const pattern = query ? projectSearchPattern(query) : null;
  if (!win.days) {
    const inner = `SELECT p.id, p.name, p.name_lc, p.total n,
       ROW_NUMBER() OVER (ORDER BY p.total DESC, p.name_lc ASC) rank
       FROM projects p
       WHERE p.name IS NOT NULL AND p.total > 0`;
    const stmt = query
      ? env.DB.prepare(`SELECT id, name, n, rank FROM (${inner}) WHERE name_lc LIKE ? ESCAPE '!'`)
      : env.DB.prepare(`${inner} ORDER BY p.total DESC, p.name_lc ASC`);
    const { results } = await (query ? stmt.bind(pattern) : stmt).all();
    return results;
  }
  const inner = `SELECT p.id, p.name, p.name_lc, SUM(c.n) n,
     ROW_NUMBER() OVER (ORDER BY SUM(c.n) DESC, p.name_lc ASC) rank
     FROM counts c JOIN projects p ON p.id = c.project
     WHERE c.day >= ? AND p.name IS NOT NULL
     GROUP BY c.project HAVING SUM(c.n) > 0`;
  const stmt = query
    ? env.DB.prepare(`SELECT id, name, n, rank FROM (${inner}) WHERE name_lc LIKE ? ESCAPE '!'`)
    : env.DB.prepare(`${inner} ORDER BY n DESC, p.name_lc ASC`);
  const { results } = await (query ? stmt.bind(cutoffFor(win.days), pattern) : stmt.bind(cutoffFor(win.days))).all();
  return results;
}

async function agentLeaderboard(env, key) {
  const win = WINDOWS.get(key);
  const time = win.days ? 'AND c.day >= ?' : '';
  const table = win.days ? 'counts' : 'project_agent_totals';
  const stmt = env.DB.prepare(
    `SELECT c.agent, SUM(c.n) n
     FROM ${table} c JOIN projects p ON p.id = c.project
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

function renderRankedRows(rows, emptyMessage, renderName, cellAttrs = () => '') {
  if (!rows.length) return `<p class="empty">${emptyMessage}</p>`;
  const body = rows.map((r, i) => `<tr><td class="rank">${r.rank ?? i + 1}</td>`
    + `<td>${renderName(r, i)}</td>`
    + `<td class="count"${cellAttrs(r, i)}>${r.n.toLocaleString('en-US')}</td></tr>`).join('');
  return `<table class="board"><tbody>${body}</tbody></table>`;
}

function vtName(prefix, id) {
  const digits = String(id).match(PROJECT_RE)?.[1];
  return digits ? ` style="view-transition-name:vt-${prefix}-${digits}"` : '';
}

function renderProjectRows(rows, query = '') {
  const emptyMessage = query ? 'No projects match your search.' : 'No public projects tracked yet.';
  return renderRankedRows(rows, emptyMessage, (r, i) =>
    `<a href="${esc(projectHref(r.name))}"${i < 60 ? vtName('p', r.id) : ''}>${esc(r.name)}</a>`,
    (r, i) => i < 60 ? vtName('n', r.id) : '',
  );
}

function renderAgentRows(rows) {
  return renderRankedRows(rows, 'No prompts counted yet.', r =>
    esc(AGENT_NAMES[r.agent] ?? r.agent),
  );
}

function windowNav(current, query = '') {
  const links = [...WINDOWS].map(([key, win]) => {
    const params = new URLSearchParams({ window: key });
    if (query) params.set('q', query);
    const href = `?${params.toString()}`;
    return `<a href="${esc(href)}"${key === current ? ' aria-current="page"' : ''}>${win.label}</a>`;
  }).join('');
  return `<nav class="windows" aria-label="Time window">${links}</nav>`;
}

function projectSearch(query, current) {
  return `<form class="project-search" method="get" role="search">`
    + `<input type="hidden" name="window" value="${esc(current)}">`
    + `<input type="search" name="q" value="${esc(query)}" placeholder="Search projects" aria-label="Search projects" maxlength="100">`
    + '<button type="submit">Search</button></form>';
}

async function getLeaderboard(url, request, env, ctx) {
  const cache = caches.default;
  const agents = url.pathname === '/leaderboards/agents';
  const projects = !agents;
  const win = windowKey(url.searchParams.get('window') ?? 'today');
  const query = projects ? leaderboardQuery(url.searchParams.get('q')) : '';
  const control = cacheControl(120);
  const key = cacheKey(url, [['window', win], ['q', query || null], ['theme', themeMode(request)]]);
  const cached = await cache.match(key);
  if (cached) return cachedResponse(cached, control);

  const rows = agents ? await agentLeaderboard(env, win) : await projectLeaderboard(env, win, query);
  const title = agents ? 'Agents leaderboard' : 'Projects leaderboard';
  const note = agents
    ? 'Coding agents ranked by prompts reported through hmp; counts are not independently verified.'
    : 'Public GitHub repositories ranked by prompts reported through hmp; counts are not independently verified.';
  const board = agents ? renderAgentRows(rows) : renderProjectRows(rows, query);
  const controls = `<div class="board-tools">${windowNav(win, projects ? query : '')}${projects ? projectSearch(query, win) : ''}</div>`;
  const body = `<section class="board-page"><header class="board-head"><div class="board-title"><h1>${title}</h1><p class="muted">${note}</p></div>`
    + `${controls}</header><div class="board-scroll" tabindex="0">${board}</div></section>`;
  const state = new URLSearchParams({ window: win });
  if (query) state.set('q', query);
  const backTarget = `${url.pathname}?${state.toString()}`;
  const res = new Response(shell(`${agents ? 'Agents' : 'Projects'} | how many prompts?`, body, request, false, backTarget, {
    path: url.pathname,
    noindex: Boolean(query),
    description: agents
      ? 'Which AI coding agents get the most prompts: Claude Code, Codex, Cursor, Devin, and Gemini CLI, ranked by prompts counted with how many prompts?.'
      : 'Public GitHub repositories ranked by how many AI prompts went into them, counted with how many prompts?.',
  }), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': control,
      Vary: 'Cookie',
      ...HTML_SECURITY_HEADERS,
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

function breakdownTable(rows, total, renderName) {
  if (!rows.length) return '<p class="empty">No prompts counted yet.</p>';
  const body = rows.map(r => {
    const pct = total > 0 ? Math.round(r.n / total * 100) : 0;
    return `<tr><td>${renderName(r)}</td>`
      + `<td class="count">${r.n.toLocaleString('en-US')}</td>`
      + `<td class="share">${pct}%</td></tr>`;
  }).join('');
  return `<table class="split"><tbody>${body}</tbody></table>`;
}

async function renderPage(proj, path, env, request) {
  const { results: agentRows } = await env.DB.prepare(
    'SELECT agent, SUM(n) n FROM counts WHERE project = ? GROUP BY agent ORDER BY n DESC, agent ASC',
  ).bind(proj.id).all();
  const agentTable = breakdownTable(agentRows, proj.total, r => esc(AGENT_NAMES[r.agent] ?? r.agent));
  const totalNumber = proj.total.toLocaleString('en-US');
  const totalLabel = proj.total === 1 ? 'prompt' : 'prompts';
  const badgePath = `${path}.svg?v=${proj.total}`;
  const githubPath = String(proj.name).split('/').map(encodeURIComponent).join('/');
  const body = `<section class="project-detail" tabindex="0" aria-label="Project count"><header class="project-top"><h1${vtName('p', proj.id)}><a href="https://github.com/${esc(githubPath)}">${esc(proj.name)}</a></h1>`
    + `<div class="project-widgets"${vtName('n', proj.id)} title="${totalNumber} ${totalLabel}">${badgeImg(badgePath, proj.total, `${totalNumber} ${totalLabel}`)}</div></header>`
    + `<div class="breakdowns"><section class="breakdown"><h2 id="project-agents">Agents used</h2><div class="breakdown-scroll" tabindex="0" role="region" aria-labelledby="project-agents">${agentTable}</div></section></div></section>`;
  return shell(`${proj.name}: ${totalNumber} ${totalLabel} | how many prompts?`, body, request, false, path, {
    path: `/github/${githubPath}`,
    description: `${proj.name} has ${totalNumber} AI ${totalLabel} counted by how many prompts?, broken down by coding agent.`,
  });
}

function renderUntracked(rest, path, request) {
  const body = `<section class="untracked" tabindex="0" aria-label="Repository setup"><h1>${esc(rest)}</h1>${badgeImg(path + '.svg', null)}`
    + `<p><strong>${esc(rest)} isn't tracked yet.</strong></p>`
    + `<p>You need push access to a public GitHub repository. Paste this prompt into your coding agent while working in this repository:</p>`
    + `<pre class="install-prompt" tabindex="0" aria-label="Installation prompt">${esc(INSTALL_PROMPT)}</pre>`
    + `<p>Run <code>npx -y how-many-prompts</code> in this repository if you prefer the terminal. After signing in, send a prompt and refresh this page. Private and non-GitHub repositories are not counted.</p><p><a href="/">Track your own repository</a></p></section>`;
  return shell(`${rest} isn't tracked yet`, body, request, false, path, { noindex: true });
}

async function getPage(url, env, request, ctx) {
  const m = url.pathname.match(/^\/github\/([^/]+\/[^/]+)$/);
  if (!m) return new Response('not found', { status: 404 });

  const cache = caches.default;
  const control = cacheControl(5);
  const key = cacheKey(url, [['theme', themeMode(request)]]);
  const cached = await cache.match(key);
  if (cached) return cachedResponse(cached, control);

  const proj = await resolveProject(m[1], env);
  const tracked = proj && proj.total > 0;
  if (!tracked) {
    return new Response(renderUntracked(m[1], url.pathname, request), {
      status: 404,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...HTML_SECURITY_HEADERS,
      },
    });
  }

  const res = new Response(await renderPage(proj, url.pathname, env, request), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': control,
      Vary: 'Cookie',
      ...HTML_SECURITY_HEADERS,
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---- Event ingest ---------------------------------------------------------

function loopbackHost(host) {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '[::1]' || h === '::1' || h.startsWith('127.');
}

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
  const postUrl = new URL(request.url);
  if (postUrl.protocol === 'http:' && !loopbackHost(postUrl.hostname)) {
    return json({ error: 'https_required' }, 403);
  }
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

  const hash = await sha512hex(token);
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
      'INSERT INTO counts(project,day,agent,n) SELECT ?,?,?,1 WHERE NOT EXISTS (SELECT 1 FROM seen WHERE turn_id = ?) ON CONFLICT(project,day,agent) DO UPDATE SET n = n + 1',
    ).bind(e.project, day, e.agent, e.turn_id));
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
  if (Number.isNaN(t) || t < now - MAX_EVENT_AGE_MS || t > now + DAY_MS) return false;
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

async function sha512hex(text) {
  const buf = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function identifyUser(hash, token, env, now) {
  const row = await env.DB.prepare('SELECT user, checked_at, valid FROM tokens WHERE hash = ?')
    .bind(hash).first();
  if (row) {
    const ttl = row.valid ? CACHE_RETENTION_MS : INVALID_TOKEN_CACHE_MS;
    if (now - row.checked_at < ttl) return row.valid ? row.user : null;
  }

  let res;
  try {
    res = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'how-many-prompts' },
    });
  } catch {
    return 'host_error';
  }
  if (res.status === 401) {
    await env.DB.prepare(
      'INSERT INTO tokens(hash,user,valid,checked_at) VALUES (?,?,0,?) ON CONFLICT(hash) DO UPDATE SET user = excluded.user, valid = excluded.valid, checked_at = excluded.checked_at',
    ).bind(hash, '', now).run();
    return null;
  }
  if (!res.ok) return 'host_error';
  const me = await res.json();
  if (!Number.isSafeInteger(me?.id) || me.id <= 0) return 'host_error';
  const user = `github:${me.id}`;
  await env.DB.prepare(
    'INSERT INTO tokens(hash,user,valid,checked_at) VALUES (?,?,1,?) ON CONFLICT(hash) DO UPDATE SET user = excluded.user, valid = excluded.valid, checked_at = excluded.checked_at',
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
  if (res.status === 404) return { ok: false };
  if (!res.ok) return 'host_error';
  const repo = await res.json();
  if (repo.private) {
    await hideProject(env, project);
    return { ok: false };
  }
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
