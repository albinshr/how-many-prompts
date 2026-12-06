import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';

const get = path => SELF.fetch(`https://x${path}`);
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
  env.DB.prepare('INSERT INTO counts(project,day,agent,user,n) VALUES (?,?,?,?,?)')
    .bind(project, day, agent, 'github:1', n).run();

const day = offset => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM counts'),
    env.DB.prepare('DELETE FROM projects'),
  ]);
});

describe('project page', () => {
  it('tracked page: exact total, chart of 90 days, agent split', async () => {
    await addProject('github:555', 'Owner/Page', 'github:owner/page', 1342);
    await addCount('github:555', day(0), 'claude-code', 900);
    await addCount('github:555', day(1), 'claude-code', 300);
    await addCount('github:555', day(120), 'claude-code', 100); // outside the chart window
    await addCount('github:555', day(2), 'codex', 42);
    const res = await get('/github/owner/page');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'none'");
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain('<title>Owner/Page: 1,342 prompts</title>');
    expect(html).toContain('1,342 prompts');
    expect(html).toContain('href="https://github.com/Owner/Page"');
    expect(html).toContain('src="/github/owner/page.svg?v=1342"');
    expect(html.match(/<rect/g).length).toBe(90);
    expect(html).not.toContain(`${day(120)}: `);
    expect(html).toContain('Claude Code');
    expect(html).toContain('Codex');
    expect(html).toContain('97%');
    expect(html).toContain('3%');
    expect(html).toContain('npx how-many-prompts');
    expect(html.length).toBeLessThan(20000);
  });

  it('untracked repo: 404 HTML with the install line and grey badge', async () => {
    await mock('/repos/ghost/missing', 404, {});
    const res = await get('/github/ghost/missing');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("isn't tracked yet.");
    expect(html).toContain('Type a prompt in a supported coding agent, then refresh this page.');
    expect(html).toContain('npx how-many-prompts');
    expect(html).toContain('src="/github/ghost/missing.svg"');

    const second = await get('/github/ghost/missing');
    expect(second.status).toBe(404);
  });

  it('project page reflects a new count immediately', async () => {
    await mock('/repos/fresh/repo', 404, {});
    const before = await get('/github/fresh/repo');
    expect(before.status).toBe(404);

    await mock('/user', 200, { id: 8 });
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
  it('projects default to the last 30 days and rank by recent prompts', async () => {
    await addProject('github:9101', 'o/leader-old', 'github:o/leader-old', 100);
    await addProject('github:9102', 'o/leader-new', 'github:o/leader-new', 50);
    await addCount('github:9101', day(0), 'claude-code', 5);
    await addCount('github:9102', day(0), 'claude-code', 12);

    const res = await get('/leaderboards/projects');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    const html = await res.text();
    expect(html).toContain('<title>Top projects by prompts</title>');
    expect(html).toContain('aria-current="page">30 days</a>');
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

  it('projects seven-day window excludes older prompts', async () => {
    await addProject('github:9121', 'o/week-stale', 'github:o/week-stale', 100);
    await addProject('github:9122', 'o/week-live', 'github:o/week-live', 3);
    await addCount('github:9121', day(10), 'claude-code', 100);
    await addCount('github:9122', day(2), 'claude-code', 3);

    const res = await get('/leaderboards/projects?window=7d');
    const html = await res.text();
    expect(html).toContain('aria-current="page">7 days</a>');
    expect(html).toContain('o/week-live');
    expect(html).not.toContain('o/week-stale');
  });

  it('agents rank by aggregate prompts across tracked projects', async () => {
    await addProject('github:9131', 'o/agent-board', 'github:o/agent-board', 150000);
    await addCount('github:9131', day(0), 'codex', 100000);
    await addCount('github:9131', day(0), 'gemini', 50000);

    const res = await get('/leaderboards/agents');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>Agent leaderboard</title>');
    const codex = html.indexOf('Codex');
    const gemini = html.indexOf('Gemini CLI');
    expect(codex).toBeGreaterThan(-1);
    expect(gemini).toBeGreaterThan(-1);
    expect(codex).toBeLessThan(gemini);
    expect(html).toContain('100,000');
    expect(html).toContain('50,000');
  });

  it('leaderboards index redirects to projects and unknown windows use 30 days', async () => {
    const redirect = await SELF.fetch('https://x/leaderboards?window=7d', { redirect: 'manual' });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('Location')).toBe('https://x/leaderboards/projects?window=7d');

    const res = await get('/leaderboards/projects?window=bad');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('aria-current="page">30 days</a>');
  });
});

describe('home and HEAD', () => {
  it('light is default and the dark preference round-trips without scripts', async () => {
    await addProject('github:8897', 'o/theme', 'github:o/theme', 1);
    await addCount('github:8897', day(0), 'devin', 1);
    const light = await get('/github/o/theme');
    const lightHtml = await light.text();
    expect(lightHtml).toContain('<html lang="en" data-theme="light">');
    expect(lightHtml).toContain('href="/theme/dark?back=%2Fgithub%2Fo%2Ftheme"');
    expect(lightHtml).toContain('theme-icon-moon');
    expect(lightHtml).toContain('aria-label="Switch to dark mode"');
    expect(lightHtml).not.toContain('nav-theme');
    expect(lightHtml).not.toContain('>Dark mode<');

    const toggle = await SELF.fetch('https://x/theme/dark?back=%2Fleaderboards%2Fprojects%3Fwindow%3Dall', { redirect: 'manual' });
    expect(toggle.status).toBe(303);
    expect(toggle.headers.get('Location')).toBe('https://x/leaderboards/projects?window=all');
    expect(toggle.headers.get('Cache-Control')).toBe('no-store');
    const cookie = toggle.headers.get('Set-Cookie');
    expect(cookie).toContain('hmp_theme=dark');
    expect(cookie).toContain('HttpOnly');

    const dark = await SELF.fetch('https://x/github/o/theme', { headers: { Cookie: 'hmp_theme=dark' } });
    const darkHtml = await dark.text();
    expect(darkHtml).toContain('<html lang="en" data-theme="dark">');
    expect(darkHtml).toContain('href="/theme/light?back=%2Fgithub%2Fo%2Ftheme"');
    expect(darkHtml).toContain('theme-icon-sun');
    expect(darkHtml).toContain('aria-label="Switch to light mode"');
    expect(darkHtml).not.toContain('>Light mode<');
  });

  it('theme redirects only return to local paths', async () => {
    const res = await SELF.fetch('https://x/theme/dark?back=https%3A%2F%2Fevil.example', { redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('https://x/');
  });

  it('home explains install and privacy and links to top projects', async () => {
    await addProject('github:8899', 'o/home-top', 'github:o/home-top', 777);
    const res = await get('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('npx how-many-prompts');
    expect(html).toContain('How it works');
    expect(html).toContain('Run it in a public GitHub repository. Paste the printed badge snippet into README.md once.');
    expect(html).toContain('Each prompt updates the count in the README badge');
    expect(html).toContain('Prompt text never leaves your machine');
    expect(html).toContain('public GitHub repositories');
    expect(html).toContain('Top projects');
    expect(html).toContain('o/home-top');
    expect(html).toContain('href="/leaderboards/projects"');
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
