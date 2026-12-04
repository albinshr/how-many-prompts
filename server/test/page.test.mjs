import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';

const get = path => SELF.fetch(`https://x${path}`);

const mock = (host, path, status, body, times = 1) =>
  env.DB.prepare('INSERT INTO __mock_rules(key,status,body,expect) VALUES (?,?,?,?)')
    .bind(`GET ${host}${path}`, status, JSON.stringify(body), times).run();

const addProject = (id, name, nameLc, total) =>
  env.DB.prepare('INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)')
    .bind(id, name, nameLc, total, Date.now()).run();
const addCount = (project, day, agent, n) =>
  env.DB.prepare('INSERT INTO counts(project,day,agent,user,n) VALUES (?,?,?,?,?)')
    .bind(project, day, agent, 'github:1', n).run();

const day = offset => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);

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
    const html = await res.text();
    expect(html).toContain('<title>Owner/Page: 1,342 prompts</title>');
    expect(html).toContain('1,342 prompts');
    expect(html).toContain('href="https://github.com/Owner/Page"');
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
    await mock('api.github.com', '/repos/ghost/missing', 404, {});
    const res = await get('/github/ghost/missing');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("isn't tracked yet.");
    expect(html).toContain('npx how-many-prompts');
    expect(html).toContain('src="/github/ghost/missing.svg"');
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

  it('nested gitlab path and p_ page render', async () => {
    await addProject('gitlab:77', 'grp/sub/proj', 'gitlab:grp/sub/proj', 9);
    await addCount('gitlab:77', day(0), 'gemini', 9);
    const g = await get('/gitlab/grp/sub/proj');
    expect(g.status).toBe(200);
    const gh = await g.text();
    expect(gh).toContain('grp/sub/proj');
    expect(gh).toContain('9 prompts');
    expect(gh).toContain('Gemini CLI');

    await addProject('p_0123456789abcdef', null, null, 3);
    await addCount('p_0123456789abcdef', day(0), 'cursor', 3);
    const p = await get('/p/p_0123456789abcdef');
    expect(p.status).toBe(200);
    const ph = await p.text();
    expect(ph).toContain('Unverified project');
    expect(ph).toContain('Not linked to a GitHub or GitLab repo');
    expect(ph).toContain('3 prompts');
  });
});
