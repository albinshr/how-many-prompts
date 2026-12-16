import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import worker, { pruneStorage } from '../src/index.mjs';

let testOrigin = 'https://x';
let testIndex = 0;
const get = path => SELF.fetch(`${testOrigin}${path}`);
const post = events => SELF.fetch('https://x/api/events', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
  body: JSON.stringify({ events }),
});

const mock = (path, status, body, times = 1) =>
  env.DB.prepare('INSERT INTO __mock_rules(key,status,body,expect) VALUES (?,?,?,?)')
    .bind(`GET api.github.com${path}`, status, JSON.stringify(body), times).run();

const addProject = (id, name, nameLc, total) =>
  env.DB.prepare('INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)')
    .bind(id, name, nameLc, total, Date.now()).run();
const addCount = (project, day, agent, n) =>
  env.DB.prepare('INSERT INTO counts(project,day,agent,n) VALUES (?,?,?,?)')
    .bind(project, day, agent, n).run();

const day = offset => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);

beforeEach(async () => {
  testIndex += 1;
  testOrigin = `https://t${testIndex}.test`;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM counts'),
    env.DB.prepare('DELETE FROM projects'),
  ]);
});

describe('favicon', () => {
  it('links the shared icon from every page', async () => {
    for (const path of ['/', '/privacy', '/leaderboards/agents', '/leaderboards/projects']) {
      const res = await get(path);
      expect(await res.text()).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
      expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'sha256-");
    }
  });

  it('serves a cacheable SVG for GET and matching headers for HEAD', async () => {
    const res = await get('/favicon.svg');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=86400, s-maxage=86400');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const svg = await res.text();
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('#6E44FF');
    expect(svg).not.toContain('<script');
    const head = await SELF.fetch(`${testOrigin}/favicon.svg`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect([...head.headers]).toEqual([...res.headers]);
    expect(await head.text()).toBe('');
  });
});

describe('search engines', () => {
  it('home leads with the searched phrase and describes the tool', async () => {
    const html = await (await get('/')).text();
    expect(html).toContain('<title>how many prompts? Count the AI prompts behind your GitHub repo</title>');
    expect(html).toMatch(/<meta name="description" content="how many prompts\? [^"]*README badge[^"]*">/);
    expect(html).toContain('<link rel="canonical" href="https://howmanyprompts.dev/">');
    expect(html).toContain('<meta property="og:title" content="how many prompts? Count the AI prompts behind your GitHub repo">');
    expect(html).toContain('<meta property="og:url" content="https://howmanyprompts.dev/">');
    expect(html).toContain('<meta property="og:site_name" content="how many prompts?">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).not.toContain('name="robots"');
    const ld = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/);
    const data = JSON.parse(ld[1]);
    expect(data['@graph'].map(node => node['@type'])).toEqual(['WebSite', 'SoftwareApplication']);
    expect(data['@graph'][0].name).toBe('how many prompts?');
    expect(html.match(/<script/g)).toHaveLength(2);
  });

  it('pages get their own description and canonical URL', async () => {
    await addProject('github:4242', 'Owner/Seo', 'github:owner/seo', 7);
    await addCount('github:4242', day(0), 'codex', 7);
    const project = await (await get('/github/owner/seo?ref=x')).text();
    expect(project).toContain('<link rel="canonical" href="https://howmanyprompts.dev/github/Owner/Seo">');
    expect(project).toContain('<meta name="description" content="Owner/Seo has 7 AI prompts counted by how many prompts?, broken down by coding agent.">');
    expect(project).not.toContain('<script');
    const privacy = await (await get('/privacy')).text();
    expect(privacy).toContain('<link rel="canonical" href="https://howmanyprompts.dev/privacy">');
    const board = await (await get('/leaderboards/projects?window=week')).text();
    expect(board).toContain('<link rel="canonical" href="https://howmanyprompts.dev/leaderboards/projects">');
    expect(board).not.toContain('name="robots"');
  });

  it('keeps search results and untracked repos out of the index', async () => {
    const search = await (await get('/leaderboards/projects?q=abc')).text();
    expect(search).toContain('<meta name="robots" content="noindex">');
    await mock('/repos/ghost/seo', 404, {});
    const untracked = await (await get('/github/ghost/seo')).text();
    expect(untracked).toContain('<meta name="robots" content="noindex">');
    expect(untracked).not.toContain('rel="canonical"');
  });

  it('robots.txt points to the sitemap on production and blocks other hosts', async () => {
    const res = await SELF.fetch('https://howmanyprompts.dev/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    const text = await res.text();
    expect(text).toContain('User-agent: *\nAllow: /\n');
    expect(text).toContain('Disallow: /theme/');
    expect(text).toContain('Disallow: /api/');
    expect(text).toContain('Sitemap: https://howmanyprompts.dev/sitemap.xml');
    const staging = await (await get('/robots.txt')).text();
    expect(staging).toBe('User-agent: *\nDisallow: /\n');
  });

  it('sitemap lists static pages and tracked projects only', async () => {
    await addProject('github:4343', 'Owner/Mapped', 'github:owner/mapped', 3);
    await addProject('github:4344', 'o/empty', 'github:o/empty', 0);
    const res = await get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
    const xml = await res.text();
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    for (const path of ['/', '/privacy', '/leaderboards/projects', '/leaderboards/agents', '/github/Owner/Mapped']) {
      expect(xml).toContain(`<loc>https://howmanyprompts.dev${path}</loc>`);
    }
    expect(xml).not.toContain('o/empty');
  });
});

describe('project page', () => {
  it('offers stable badge and project links', async () => {
    await addProject('github:557', 'Owner/Shared', 'github:owner/shared', 12);
    const res = await get('/github/owner/shared?ref=untrusted');
    const html = await res.text();
    expect(html).toContain('tabindex="0" aria-label="Project count"');
    expect(html).toMatch(/\.project-detail\{[^}]*max-height:calc\(100svh - 88px\)/);
    expect(html).not.toContain('<summary>');
    expect(html).not.toContain('class="sharing"');
    expect(html).not.toContain('?ref=untrusted');
    expect(html).not.toContain('<script');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'sha256-");
  });

  it('tracked page: widgets plus agent breakdown', async () => {
    await addProject('github:555', 'Owner/Page', 'github:owner/page', 1342);
    await addCount('github:555', day(0), 'claude-code', 900);
    await addCount('github:555', day(1), 'claude-code', 300);
    await addCount('github:555', day(120), 'claude-code', 100);
    await addCount('github:555', day(2), 'codex', 42);
    const res = await get('/github/owner/page');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=5, s-maxage=5');
    expect(res.headers.get('Vary')).toBe('Cookie');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'sha256-");
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain('<title>Owner/Page: 1,342 prompts | how many prompts?</title>');
    expect(html).toContain('class="project-detail"');
    expect(html).toContain('class="project-widgets"');
    expect(html).toContain('class="breakdowns"');
    expect(html).toContain('class="breakdown-scroll" tabindex="0" role="region" aria-labelledby="project-agents"');
    expect(html).not.toContain('<div class="total-widget">');
    expect(html).not.toContain('Counts are reported by hmp clients');
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain('alt="1,342 prompts"');
    expect(html).toContain('href="https://github.com/Owner/Page"');
    expect(html).toContain('src="/github/owner/page.svg?v=1342"');
    expect(html).not.toContain('<strong>1,342</strong>');
    expect(html).toContain('<h2 id="project-agents">Agents used</h2>');
    expect(html).not.toContain('<h2>By user</h2>');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Codex');
    expect(html).toContain('97%');
    expect(html).toContain('3%');
    expect(html).not.toContain('Last 90 days');
    expect(html).not.toContain('<rect');
    expect(html).not.toContain('github:555');
    expect(html).not.toContain('<footer>');
    expect(html.length).toBeLessThan(20000);
  });

  it('shows each supported agent with its own project count', async () => {
    await addProject('github:556', 'Owner/Agents', 'github:owner/agents', 15);
    const agents = [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['cursor', 'Cursor'], ['devin', 'Devin'], ['gemini', 'Gemini CLI']];
    for (const [i, [agent]] of agents.entries()) {
      await addCount('github:556', day(0), agent, i + 1);
    }
    const html = await (await get('/github/owner/agents')).text();
    for (const [i, [, label]] of agents.entries()) {
      expect(html).toContain(`<td>${label}</td><td class="count">${i + 1}</td>`);
    }
  });

  it('tracked pages cache for five seconds with theme-aware junk-resistant keys', async () => {
    await addProject('github:667', 'o/cache', 'github:o/cache', 5);
    await addCount('github:667', day(0), 'codex', 5);
    const first = await get('/github/o/cache');
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('src="/github/o/cache.svg?v=5"');

    await env.DB.prepare('UPDATE projects SET total = 6 WHERE id = ?').bind('github:667').run();
    const second = await get('/github/o/cache?nocache=1');
    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('public, max-age=5, s-maxage=5');
    const secondHtml = await second.text();
    expect(secondHtml).toContain('src="/github/o/cache.svg?v=5"');
    expect(secondHtml).toContain('back=%2Fgithub%2Fo%2Fcache');
    expect(secondHtml).not.toContain('nocache');

    const dark = await SELF.fetch(`${testOrigin}/github/o/cache`, { headers: { Cookie: 'hmp_theme=dark' } });
    expect(dark.status).toBe(200);
    const darkHtml = await dark.text();
    expect(darkHtml).toContain('data-theme="dark"');
    expect(darkHtml).toContain('src="/github/o/cache.svg?v=6"');
  });

  it('untracked repo: 404 HTML with the install line and grey badge', async () => {
    await mock('/repos/ghost/missing', 404, {});
    const res = await get('/github/ghost/missing');
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain("isn't tracked yet.");
    expect(html).toContain('Run <code>npx -y how-many-prompts</code> in this repository');
    expect(html).toContain('Paste this prompt into your coding agent');
    expect(html).toContain('tabindex="0" aria-label="Installation prompt"');
    expect(html).toContain('You need push access to a public GitHub repository.');
    expect(html).not.toContain('<footer>');
    expect(html).toContain('src="/github/ghost/missing.svg"');

    const second = await get('/github/ghost/missing');
    expect(second.status).toBe(404);
  });

  it('project page reflects a new count immediately', async () => {
    await mock('/repos/fresh/repo', 404, {});
    const before = await get('/github/fresh/repo');
    expect(before.status).toBe(404);

    await mock('/user', 200, { id: 8, login: 'fresh-user' });
    await mock('/repositories/141', 200, {
      id: 141, full_name: 'Fresh/Repo', private: false, permissions: { push: true },
    });
    const posted = await post([{
      project: 'github:141', agent: 'codex', turn_id: 'b'.repeat(64), ts: new Date().toISOString(),
    }]);
    expect((await posted.json()).counted).toBe(1);

    const after = await get('/github/fresh/repo');
    expect(after.status).toBe(200);
    const html = await after.text();
    expect(html).toContain('1 prompt');
    expect(html).not.toContain('1 prompts');
    expect(html).toContain('src="/github/fresh/repo.svg?v=1"');
    expect(html).not.toContain('<h2>By user</h2>');
  });

  it('project name with markup is escaped', async () => {
    await addProject('github:666', 'o<script>/r', 'github:o%3cscript%3e/r', 5);
    await addCount('github:666', day(0), 'devin', 5);
    const res = await get('/github/o%3Cscript%3E/r');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('o&lt;script&gt;/r');
    expect(html).not.toContain('o<script>');

  });

});

describe('leaderboards', () => {
  it('projects default to today and rank by recent prompts', async () => {
    await addProject('github:9101', 'o/leader-old', 'github:o/leader-old', 100);
    await addProject('github:9102', 'o/leader-new', 'github:o/leader-new', 50);
    await addCount('github:9101', day(0), 'claude-code', 5);
    await addCount('github:9102', day(0), 'claude-code', 12);

    const res = await get('/leaderboards/projects');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    const html = await res.text();
    expect(html).toContain('<title>Projects | how many prompts?</title>');
    expect(html).toContain('aria-current="page">today</a>');
    const newer = html.indexOf('o/leader-new');
    const older = html.indexOf('o/leader-old');
    expect(newer).toBeGreaterThan(-1);
    expect(older).toBeGreaterThan(-1);
    expect(newer).toBeLessThan(older);
    expect(html).toContain('href="/github/o/leader-new"');
  });

  it('projects all-time ranks by project totals', async () => {
    await addProject('github:9111', 'o/all-big', 'github:o/all-big', 100);
    await addProject('github:9112', 'o/all-small', 'github:o/all-small', 50);
    await addCount('github:9111', day(0), 'claude-code', 5);
    await addCount('github:9112', day(0), 'claude-code', 12);

    const res = await get('/leaderboards/projects?window=all');
    const html = await res.text();
    expect(html).toContain('aria-current="page">all time</a>');
    const big = html.indexOf('o/all-big');
    const small = html.indexOf('o/all-small');
    expect(big).toBeGreaterThan(-1);
    expect(small).toBeGreaterThan(-1);
    expect(big).toBeLessThan(small);
  });

  it('keeps all-time project and agent rankings after retention cleanup', async () => {
    await addProject('github:9311', 'o/forever-alpha', 'github:o/forever-alpha', 8);
    await addProject('github:9312', 'o/forever-beta', 'github:o/forever-beta', 8);
    await addCount('github:9311', day(365), 'codex', 8);
    await addCount('github:9312', day(365), 'gemini', 8);
    await addProject('github:9313', null, null, 1000);
    await addCount('github:9313', day(365), 'cursor', 1000);
    await pruneStorage(env);

    const projects = await (await get('/leaderboards/projects?window=all')).text();
    expect(projects.indexOf('o/forever-alpha')).toBeGreaterThan(-1);
    expect(projects.indexOf('o/forever-alpha')).toBeLessThan(projects.indexOf('o/forever-beta'));
    expect(projects).not.toContain('1,000');
    const agents = await (await get('/leaderboards/agents?window=all')).text();
    expect(agents).toContain('Codex');
    expect(agents).toContain('Gemini CLI');
    expect(agents).not.toContain('<td>Cursor</td>');
    expect(agents.match(/class="count">8<\/td>/g)).toHaveLength(2);
  });

  it('maintains all-time agent rollups atomically and respects current visibility', async () => {
    await addProject('github:9321', 'o/rollup', 'o/rollup', 7);
    await addCount('github:9321', day(365), 'codex', 3);
    await addCount('github:9321', day(0), 'codex', 4);
    const total = () => env.DB.prepare(
      'SELECT n FROM project_agent_totals WHERE project = ? AND agent = ?',
    ).bind('github:9321', 'codex').first('n');
    expect(await total()).toBe(7);
    await env.DB.prepare('UPDATE counts SET n = n + 2 WHERE project = ? AND day = ?')
      .bind('github:9321', day(0)).run();
    expect(await total()).toBe(9);
    await expect(env.DB.batch([
      env.DB.prepare('UPDATE counts SET n = n + 10 WHERE project = ?').bind('github:9321'),
      env.DB.prepare('INSERT INTO counts(project,day,agent,n) VALUES (?,?,?,?)')
        .bind('github:9321', day(0), 'codex', 1),
    ])).rejects.toThrow();
    expect(await total()).toBe(9);
    const visible = await (await get('/leaderboards/agents?window=all')).text();
    expect(visible).toContain('class="count">9</td>');
    await env.DB.prepare('UPDATE projects SET name = NULL WHERE id = ?').bind('github:9321').run();
    const hidden = await SELF.fetch('https://rollup-hidden.test/leaderboards/agents?window=all');
    expect(await hidden.text()).not.toContain('<td>Codex</td>');
    await env.DB.prepare('DELETE FROM counts WHERE project = ?').bind('github:9321').run();
    expect(await total()).toBe(0);
  });

  it('uses the permanent ranking index without a temporary sort', async () => {
    const { results } = await env.DB.prepare(
      'EXPLAIN QUERY PLAN SELECT p.id, p.name, p.total n FROM projects p WHERE p.name IS NOT NULL AND p.total > 0 ORDER BY p.total DESC, p.name_lc ASC',
    ).all();
    expect(results.some(row => row.detail.includes('projects_all_time'))).toBe(true);
    expect(results.some(row => row.detail.includes('TEMP B-TREE'))).toBe(false);
  });

  it('projects today window shows only prompts counted today', async () => {
    await addProject('github:9115', 'o/today-old', 'github:o/today-old', 100);
    await addProject('github:9116', 'o/today-live', 'github:o/today-live', 3);
    await addCount('github:9115', day(1), 'claude-code', 100);
    await addCount('github:9116', day(0), 'claude-code', 3);

    const res = await get('/leaderboards/projects?window=today');
    const html = await res.text();
    expect(html).toContain('aria-current="page">today</a>');
    expect(html).toContain('o/today-live');
    expect(html).not.toContain('o/today-old');
  });

  it('projects week window excludes older prompts', async () => {
    await addProject('github:9121', 'o/week-stale', 'github:o/week-stale', 100);
    await addProject('github:9122', 'o/week-live', 'github:o/week-live', 3);
    await addCount('github:9121', day(10), 'claude-code', 100);
    await addCount('github:9122', day(2), 'claude-code', 3);

    const res = await get('/leaderboards/projects?window=week');
    const html = await res.text();
    expect(html).toContain('aria-current="page">this week</a>');
    expect(html).toContain('o/week-live');
    expect(html).not.toContain('o/week-stale');
  });

  it('projects search filters results, preserves the window, and uses separate cache entries', async () => {
    await addProject('github:9123', 'o/search-alpha', 'github:o/search-alpha', 8);
    await addProject('github:9124', 'o/search-beta', 'github:o/search-beta', 9);
    await addCount('github:9123', day(0), 'claude-code', 8);
    await addCount('github:9124', day(0), 'claude-code', 9);

    const res = await get('/leaderboards/projects?window=week&q=alpha');
    expect(res.headers.get('Content-Security-Policy')).toContain("form-action 'self'");
    const html = await res.text();
    expect(html).toContain('type="search"');
    expect(html).toContain('name="q" value="alpha"');
    expect(html).toContain('name="window" value="week"');
    expect(html).toContain('href="?window=all&amp;q=alpha"');
    expect(html).toContain('o/search-alpha');
    expect(html).not.toContain('o/search-beta');
    expect(html).toContain('<td class="rank">2</td>');
    expect(html).not.toContain('<td class="rank">1</td>');
    expect(html).toContain('class="board-scroll" tabindex="0"');
    expect(html).not.toContain('<footer>');

    const beta = await get('/leaderboards/projects?window=week&q=beta');
    const betaHtml = await beta.text();
    expect(betaHtml).toContain('o/search-beta');
    expect(betaHtml).not.toContain('o/search-alpha');
    expect(betaHtml).toContain('<td class="rank">1</td>');

    const empty = await get('/leaderboards/projects?window=week&q=missing');
    expect(await empty.text()).toContain('No projects match your search.');
  });

  it('leaderboard cache hits use canonical filter state in theme links', async () => {
    const first = await get('/leaderboards/projects?window=week&q=canonicalzzz&junk=first');
    expect(first.status).toBe(200);
    const second = await get('/leaderboards/projects?window=week&q=canonicalzzz&junk=second');
    expect(second.status).toBe(200);
    const html = await second.text();
    expect(html).toContain('back=%2Fleaderboards%2Fprojects%3Fwindow%3Dweek%26q%3Dcanonicalzzz');
    expect(html).not.toContain('junk');
  });

  it('projects leaderboard is not capped at 100 projects', async () => {
    const stmts = [];
    for (let i = 0; i <= 100; i++) {
      const suffix = String(i).padStart(3, '0');
      const name = `o/cap-${suffix}`;
      stmts.push(env.DB.prepare('INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)')
        .bind(`github:92${suffix}`, name, `github:${name}`, 200 - i, Date.now()));
    }
    await env.DB.batch(stmts);

    const res = await get('/leaderboards/projects?window=all&q=cap-');
    const html = await res.text();
    expect(html).toContain('o/cap-100');
  });

  it('agents rank by aggregate prompts across tracked projects', async () => {
    await addProject('github:9131', 'o/agent-board', 'github:o/agent-board', 150000);
    await addCount('github:9131', day(0), 'codex', 100000);
    await addCount('github:9131', day(0), 'gemini', 50000);

    const res = await get('/leaderboards/agents');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>Agents | how many prompts?</title>');
    const codex = html.indexOf('Codex');
    const gemini = html.indexOf('Gemini CLI');
    expect(codex).toBeGreaterThan(-1);
    expect(gemini).toBeGreaterThan(-1);
    expect(codex).toBeLessThan(gemini);
    expect(html).toContain('100,000');
    expect(html).toContain('50,000');
  });

  it('uses the same minimal row structure on every leaderboard', async () => {
    await addProject('github:9161', 'o/shared-board', 'github:o/shared-board', 6);
    await addCount('github:9161', day(0), 'codex', 6);

    for (const path of ['/leaderboards/projects', '/leaderboards/agents']) {
      const res = await get(path);
      const html = await res.text();
      const row = html.match(/<tr>.*?<\/tr>/)?.[0] ?? '';
      expect(row).toContain('<td class="rank">1</td>');
      expect((row.match(/<td/g) ?? []).length).toBe(3);
      expect(html).not.toContain('<td class="share"');
      expect(html).not.toContain('<td class="bar-cell"');
    }
  });

  it('users leaderboard is not available or linked', async () => {
    const res = await get('/leaderboards/users');
    expect(res.status).toBe(404);

    const projects = await get('/leaderboards/projects');
    const html = await projects.text();
    expect(html).not.toContain('href="/leaderboards/users"');
  });

  it('leaderboards index redirects to projects and unknown windows use today', async () => {
    const redirect = await SELF.fetch('https://x/leaderboards?window=week', { redirect: 'manual' });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('Location')).toBe('https://x/leaderboards/projects?window=week');

    const res = await get('/leaderboards/projects?window=bad');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('aria-current="page">today</a>');
  });

  it('legacy 7d and 30d windows map to week and month', async () => {
    await addProject('github:9171', 'o/alias-board', 'github:o/alias-board', 5);
    await addCount('github:9171', day(0), 'codex', 5);

    const week = await get('/leaderboards/projects?window=7d');
    expect((await week.text())).toContain('aria-current="page">this week</a>');
    const month = await get('/leaderboards/projects?window=30d');
    expect((await month.text())).toContain('aria-current="page">this month</a>');
  });
});

describe('private projects', () => {
  const runScheduled = async () => {
    const pending = [];
    await worker.scheduled(null, env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
  };

  it('a repository made private disappears during ingest', async () => {
    await addProject('github:9301', 'o/gone-private', 'github:o/gone-private', 9);
    await addCount('github:9301', day(0), 'codex', 9);

    await mock('/repositories/9301', 200, {
      id: 9301, full_name: 'o/gone-private', private: true, permissions: { push: true },
    });
    const res = await post([{
      project: 'github:9301', agent: 'codex',
      turn_id: 'a'.repeat(64), ts: new Date().toISOString(),
    }]);
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 1, invalid: 0 });

    const board = await (await get('/leaderboards/projects?window=all')).text();
    expect(board).not.toContain('o/gone-private');
    const sitemap = await (await get('/sitemap.xml')).text();
    expect(sitemap).not.toContain('o/gone-private');
    await mock('/repos/o/gone-private', 404, {});
    const page = await get('/github/o/gone-private');
    expect(page.status).toBe(404);
    expect(await env.DB.prepare('SELECT name FROM projects WHERE id = ?').bind('github:9301').first())
      .toMatchObject({ name: null });
  });

  it('scheduled revalidation hides private or deleted repositories and follows renames', async () => {
    await addProject('github:9401', 'o/went-private', 'github:o/went-private', 8);
    await addProject('github:9402', 'o/before-rename', 'github:o/before-rename', 6);
    await addCount('github:9401', day(0), 'codex', 8);
    await addCount('github:9402', day(0), 'codex', 6);
    await mock('/repositories/9401', 404, {});
    await mock('/repositories/9402', 200, { id: 9402, full_name: 'o/after-rename', private: false });

    await runScheduled();

    const board = await (await get('/leaderboards/projects?window=all')).text();
    expect(board).not.toContain('o/went-private');
    expect(board).toContain('o/after-rename');
    expect(board).not.toContain('o/before-rename');
    const sitemap = await (await get('/sitemap.xml')).text();
    expect(sitemap).not.toContain('o/went-private');
    await mock('/repos/o/went-private', 404, {});
    const page = await get('/github/o/went-private');
    expect(page.status).toBe(404);
  });
});

describe('home and HEAD', () => {
  it('keeps the same single-row primary header on every page', async () => {
    await addProject('github:8896', 'o/header', 'github:o/header', 1);
    let header;
    for (const path of ['/', '/leaderboards/projects', '/leaderboards/agents', '/github/o/header', '/privacy']) {
      const html = await (await get(path)).text();
      const current = html.match(/<header class="site-nav">[\s\S]*?<\/header>/)[0];
      const normalized = current.replace(/back=[^" ]*/g, 'back=page').replace(/ aria-current="page"/g, '');
      header ??= normalized;
      expect(normalized).toBe(header);
      expect(html).toContain('.site-nav nav{flex:1;display:flex;align-items:center;gap:4px}');
      expect(html).toContain('.site-nav nav .theme-link{margin-left:auto}');
      expect(html).not.toContain('.home-shell .site-nav');
      expect(html).not.toContain('flex-basis:100%');
    }
  });

  it('keeps the install content reachable in short mobile viewports with only the hashed copy script', async () => {
    const res = await get('/');
    const html = await res.text();
    const csp = res.headers.get('Content-Security-Policy');
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
    expect(html).toContain('<section class="home" tabindex="0" aria-labelledby="home-title">');
    expect(html).toMatch(/\.home\{[^}]*justify-content:safe center/);
    expect(html).toContain('.home>*{flex:none}');
    expect(html).toContain('id="copy-prompt"');
    expect(html).toContain('aria-label="Copy prompt" hidden');
    expect(html).toContain('.copy-btn[hidden]{display:none}');
    expect(html).toContain('id="copy-status" role="status"></span>');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    expect(scripts).toHaveLength(1);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scripts[0]));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    const withoutScripts = html.replace(/<script>[\s\S]*?<\/script>/g, '')
      .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '');
    expect(withoutScripts).not.toContain('<script');
  });

  it('follows the OS theme by default and manual preferences round-trip without scripts', async () => {
    await addProject('github:8897', 'o/theme', 'github:o/theme', 1);
    await addCount('github:8897', day(0), 'devin', 1);
    const system = await get('/github/o/theme');
    const systemHtml = await system.text();
    expect(systemHtml).toContain('<html lang="en"><head>');
    expect(systemHtml).toContain('@media (prefers-color-scheme:dark)');
    expect(systemHtml).toContain(':root:not([data-theme])');
    expect(systemHtml).toContain('<meta name="color-scheme" content="light dark">');
    expect(systemHtml).toContain('@media (prefers-reduced-motion:no-preference)');
    expect(systemHtml).toContain('@view-transition{navigation:auto}');
    expect(systemHtml).toContain('@property --paper');
    expect(systemHtml).toContain('transition:--paper 320ms');
    expect(systemHtml).toContain('::view-transition-old(root){animation:140ms ease-in both vt-fade-out}');
    expect(systemHtml).toContain('::view-transition-new(root){animation:260ms ease-out 60ms both vt-fade-in}');
    expect(systemHtml).toContain('::view-transition-group(*){animation-duration:280ms');
    expect(systemHtml).toContain('.site-nav{view-transition-name:site-nav}');
    expect(systemHtml).toContain('.site-nav nav a[aria-current]{view-transition-name:nav-current}');
    expect(systemHtml).toContain('.theme-link{view-transition-name:theme-toggle}');
    expect(systemHtml).toContain('.board-title h1{view-transition-name:board-title}');
    expect(systemHtml).toContain('.windows{view-transition-name:board-windows}');
    expect(systemHtml).toContain('.windows a[aria-current]{view-transition-name:window-current}');
    expect(systemHtml).toContain('.board tbody tr:hover,.split tbody tr:hover{background:var(--surface)}');
    expect(systemHtml).toContain('a:hover .badge{transform:scale(1.03)}');
    expect(systemHtml).toContain('<h1 style="view-transition-name:vt-p-8897">');
    expect(systemHtml).toContain('--dur-fast:120ms');
    expect(systemHtml).toContain('--ease-out:cubic-bezier(.16,1,.3,1)');
    expect(systemHtml).toContain('transition:color var(--dur-fast) var(--ease-out)');
    expect(systemHtml).toContain('@media (prefers-reduced-motion:reduce)');
    expect(systemHtml).toContain('transition-duration:.01ms!important');
    const board = await get('/leaderboards/projects?window=all');
    const boardHtml = await board.text();
    expect(boardHtml).toContain('href="/github/o/theme" style="view-transition-name:vt-p-8897"');
    expect(boardHtml).toContain('<td class="count" style="view-transition-name:vt-n-8897">');
    expect(boardHtml).toContain('<a href="/leaderboards/projects" aria-current="page">Projects</a>');
    expect(boardHtml).toContain('<a href="/leaderboards/agents">Agents</a>');
    expect(systemHtml).toContain('<div class="project-widgets" style="view-transition-name:vt-n-8897"');

    expect(systemHtml).toContain('href="/theme/dark?back=%2Fgithub%2Fo%2Ftheme"');
    expect(systemHtml).toContain('href="/theme/light?back=%2Fgithub%2Fo%2Ftheme"');
    expect(systemHtml).toContain('theme-icon-moon');
    expect(systemHtml).toContain('theme-icon-sun');

    const navStart = systemHtml.indexOf('<nav aria-label="Primary">');
    const navEnd = systemHtml.indexOf('</nav>', navStart);
    const nav = systemHtml.slice(navStart, navEnd);
    expect(nav).toContain('theme-link theme-when-light');
    expect(nav).toContain('theme-link theme-when-dark');
    expect(systemHtml).not.toContain('<footer>');

    const toggle = await SELF.fetch('https://x/theme/dark?back=%2Fleaderboards%2Fprojects%3Fwindow%3Dall', { redirect: 'manual' });
    expect(toggle.status).toBe(303);
    expect(toggle.headers.get('Location')).toBe('https://x/leaderboards/projects?window=all');
    expect(toggle.headers.get('Cache-Control')).toBe('no-store');
    const cookie = toggle.headers.get('Set-Cookie');
    expect(cookie).toContain('hmp_theme=dark');
    expect(cookie).toContain('HttpOnly');

    const dark = await SELF.fetch(`${testOrigin}/github/o/theme`, { headers: { Cookie: 'hmp_theme=dark' } });
    const darkHtml = await dark.text();
    expect(darkHtml).toContain('<html lang="en" data-theme="dark">');
    expect(darkHtml).toContain('href="/theme/light?back=%2Fgithub%2Fo%2Ftheme"');
    expect(darkHtml).toContain('theme-icon-sun');
    expect(darkHtml).toContain('aria-label="Switch to light mode"');
    expect(darkHtml).not.toContain('aria-label="Switch to dark mode"');

    const lightToggle = await SELF.fetch('https://x/theme/light?back=%2Fgithub%2Fo%2Ftheme', { redirect: 'manual' });
    expect(lightToggle.headers.get('Set-Cookie')).toContain('hmp_theme=light');
    const light = await SELF.fetch(`${testOrigin}/github/o/theme`, { headers: { Cookie: 'hmp_theme=light' } });
    const lightHtml = await light.text();
    expect(lightHtml).toContain('<html lang="en" data-theme="light">');
    expect(lightHtml).toContain('href="/theme/dark?back=%2Fgithub%2Fo%2Ftheme"');
    expect(lightHtml).toContain('aria-label="Switch to dark mode"');
    expect(lightHtml).not.toContain('aria-label="Switch to light mode"');
  });

  it('theme redirects only return to local paths', async () => {
    for (const back of ['https%3A%2F%2Fevil.example', '%2F%5Cevil.example', '%2F%5C%5Cevil.example']) {
      const res = await SELF.fetch(`https://x/theme/dark?back=${back}`, { redirect: 'manual' });
      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe('https://x/');
    }
  });

  it('home is a minimal install page with a live count and privacy note', async () => {
    await addProject('github:8898', 'albinshr/how-many-prompts', 'github:albinshr/how-many-prompts', 42);
    await addProject('github:8899', 'o/home-top', 'github:o/home-top', 777);
    const res = await get('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div class="site-shell home-shell">');
    expect(html).toContain('<a class="brand" href="/">HMP</a>');
    expect(html).toContain('<h1 id="home-title">how many prompts?</h1>');
    expect(html).toContain('Paste this prompt into your coding agent');
    expect(html).toContain('Count the AI prompts behind your public repository.');
    expect(html).toContain('Sign in with GitHub, then add the badge once.');
    expect(html).toContain('Claude Code, Codex, Cursor, Devin, and Gemini CLI');
    expect(html).toContain('Node 24.22.2+');
    expect(html).toContain('tabindex="0" aria-label="Installation prompt"');
    expect(html).toContain('Install how-many-prompts in this repository.');
    expect(html).toContain('add it as the README banner: on its own line directly below the main project title and before the description.');
    expect(html).toContain('or run <code>npx -y how-many-prompts</code>');
    expect(html).toContain('class="widget-demo"');
    expect(html).toContain('The badge it adds to your README');
    expect(html).toContain('class="tool-proof"');
    expect(html).toContain('src="/github/albinshr/how-many-prompts.svg?v=42"');
    expect(html).toContain('alt="prompt count badge"');
    expect(html).not.toContain('tool-count');
    expect(html).toContain('<strong>Your prompts stay on your computer.</strong> hmp uploads that a prompt happened, never what it said.');
    expect(html).toContain('<dt>Never uploaded</dt><dd>Prompt text, code, or files.</dd>');
    expect(html).toContain('<dt>Published counts</dt><dd>A count per public repository id and name, agent, and UTC day. Counts have no user identity.</dd>');
    expect(html).toContain('<dt>Deleted automatically</dt>');
    expect(html).toContain('Turn ID hashes, never hashes of prompt text, after 90 days.');
    expect(html).toContain('Your numeric GitHub user id, SHA-512 token hash, and push-access check after 24 hours, or 30 minutes for an invalid token.');
    expect(html).not.toContain('cannot be turned back into text');
    expect(html).toContain('Rate-limit counts after the UTC day ends.');
    expect(html).not.toContain('How it works');
    expect(html).not.toContain('Top projects');
    expect(html).not.toContain('Full project leaderboard');
    expect(html).not.toContain('o/home-top');
    expect(html).not.toContain('<footer>');
    const navStart = html.indexOf('<nav aria-label="Primary">');
    const navEnd = html.indexOf('</nav>', navStart);
    const nav = html.slice(navStart, navEnd);
    expect(nav).toContain('Projects');
    expect(nav).not.toContain('Users');
    expect(nav).toContain('Agents');
    expect(nav).toContain('theme-link');
    expect(nav).toContain('href="/theme/dark?back=%2F"');
    expect(nav).toContain('href="/theme/light?back=%2F"');
  });

  it('privacy page explains retention, rights, and local control', async () => {
    const res = await get('/privacy');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'sha256-");
    expect(res.headers.get('Strict-Transport-Security')).toContain('includeSubDomains');
    expect(res.headers.get('Permissions-Policy')).toContain('camera=()');
    const html = await res.text();
    expect(html).toContain('<title>Privacy | how many prompts?</title>');
    expect(html).toContain('Prompt text is never uploaded.');
    expect(html).toContain('expire after 24 hours');
    expect(html).toContain('Turn dedupe hashes for 90 days');
    expect(html).toContain('They are hashes of turn identifiers, not prompt text.');
    expect(html).toContain('A SHA-512 token hash mapped to your numeric GitHub user id');
    expect(html).toContain('We do not claim end-to-end post-quantum protection.');
    expect(html).not.toContain('cannot be reversed');
    expect(html).toContain('rights to access, correct, delete');
    expect(html).toContain('hmp logout');
    expect(html).toContain('Rate-limit usage linked to your numeric GitHub user id');
    expect(html).toContain('Run <code>hmp logout</code> before deleting');
    expect(html).toContain('These commands do not remove counts already published.');
    expect(html).toContain('theme preference, which lasts one year');
    expect(html).toContain('right to complain to your local data-protection authority');
  });

  it('privacy scrolls as a normal document without an inset scroll region', async () => {
    const html = await (await get('/privacy')).text();
    expect(html).toContain('<header class="privacy-head"><h1 id="privacy-title">Privacy</h1>');
    expect(html).toContain('</header><h2>What is uploaded</h2>');
    expect(html).not.toContain('privacy-scroll');
    expect(html).toMatch(/\.site-shell\{[^}]*min-height:100svh/);
    expect(html).toMatch(/\.privacy-page\{[^}]*margin:0 auto/);
    expect(html).not.toContain('scrollbar-width:none');
    expect(html).not.toContain('<script');
  });

  it('HEAD answers badge and page headers without a body', async () => {
    await addProject('github:888', 'o/head', 'github:o/head', 1);
    const page = await SELF.fetch('https://x/github/o/head', { method: 'HEAD' });
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await page.text()).toBe('');
    const badge = await SELF.fetch('https://x/github/o/head.svg', { method: 'HEAD' });
    expect(badge.status).toBe(200);
    expect(badge.headers.get('Content-Type')).toBe('image/svg+xml; charset=utf-8');
    expect(await badge.text()).toBe('');
  });
});
