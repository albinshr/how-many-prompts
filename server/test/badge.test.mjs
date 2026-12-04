import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { countBadge } from '../../shared/badge.mjs';
import notTrackedSvg from '../../design/badge/svg/not-tracked.svg?raw';

// Register an outbound mock: a GET to `host + path` replies `status` + JSON body.
const mock = (host, path, status, body, times = 1) =>
  env.DB.prepare('INSERT INTO __mock_rules(key,status,body,expect) VALUES (?,?,?,?)')
    .bind(`GET ${host}${path}`, status, JSON.stringify(body), times).run();

const tid = n => String(n).padStart(64, '0');
const ev = (n, project = 'github:123', agent = 'claude-code') => ({
  project, agent, turn_id: tid(n), ts: '2026-12-01T10:00:00Z',
});

function post(events, { token = 'tok', host = 'github' } = {}) {
  return SELF.fetch('https://x/api/events', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-HMP-Host': host,
    },
    body: JSON.stringify({ events }),
  });
}

const get = path => SELF.fetch(`https://x${path}`);
const project = id => env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first();
const inSeen = t => env.DB.prepare('SELECT 1 FROM seen WHERE turn_id = ?').bind(t).first();

describe('badges', () => {
  it('unknown repo renders not-tracked', async () => {
    await mock('api.github.com', '/repos/ghost/missing', 404, {});
    const res = await get('/github/ghost/missing.svg');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(notTrackedSvg);
  });

  it('badge shows the counted total (case-insensitive name)', async () => {
    await mock('api.github.com', '/user', 200, { id: 1 });
    await mock('api.github.com', '/repositories/123', 200, {
      id: 123, full_name: 'Owner/Repo', permissions: { push: true },
    });
    const res = await post([ev(1), ev(2), ev(3)], { token: 't-ingest' });
    expect(await res.json()).toEqual({ counted: 3, duplicate: 0, denied: 0, invalid: 0 });

    const badge = await get('/github/owner/repo.svg');
    expect(await badge.text()).toBe(countBadge(3));
  });

  it('dedupes re-posted and in-batch turn_ids', async () => {
    const again = await post([ev(1), ev(2), ev(3)], { token: 't-ingest' });
    expect(await again.json()).toEqual({ counted: 0, duplicate: 3, denied: 0, invalid: 0 });
    const twice = await post([ev(4), ev(4)], { token: 't-ingest' });
    expect(await twice.json()).toEqual({ counted: 1, duplicate: 1, denied: 0, invalid: 0 });
  });

  it('denies without push access and does not mark seen', async () => {
    await mock('api.github.com', '/user', 200, { id: 2 });
    await mock('api.github.com', '/repositories/124', 200, {
      id: 124, full_name: 'No/Push', permissions: {},
    });
    const res = await post([ev(11, 'github:124')], { token: 't-nopush' });
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 1, invalid: 0 });
    expect(await inSeen(tid(11))).toBeNull();
    expect((await project('github:124')).total).toBe(0);
  });

  it('rename: badge resolves new name to stored id', async () => {
    await env.DB.prepare(
      'INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)',
    ).bind('github:555', 'o/name', 'github:o/name', 42, Date.now()).run();
    await mock('api.github.com', '/repos/n/name', 200, { id: 555 });
    const res = await get('/github/n/name.svg');
    expect(await res.text()).toBe(countBadge(42));
    expect((await project('github:555')).name_lc).toBe('github:n/name');
  });

  it('styles and headers', async () => {
    await env.DB.prepare(
      'INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)',
    ).bind('github:777', 's/t', 'github:s/t', 3000, Date.now()).run();
    const ftb = await get('/github/s/t.svg?style=for-the-badge');
    expect(await ftb.text()).toBe(countBadge(3000, 'for-the-badge'));
    const bogus = await get('/github/s/t.svg?style=bogus');
    expect(bogus.headers.get('Content-Type')).toBe('image/svg+xml; charset=utf-8');
    expect(bogus.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
    expect(await bogus.text()).toBe(countBadge(3000));
  });

  it('nested GitLab badge path works', async () => {
    await mock('gitlab.com', '/api/v4/user', 200, { id: 9 });
    await mock('gitlab.com', '/api/v4/projects/300', 200, {
      id: 300, path_with_namespace: 'g/sub/proj',
      permissions: { project_access: { access_level: 30 } },
    });
    const res = await post([ev(21, 'gitlab:300'), ev(22, 'gitlab:300')], { token: 'tg', host: 'gitlab' });
    expect(await res.json()).toEqual({ counted: 2, duplicate: 0, denied: 0, invalid: 0 });
    const badge = await get('/gitlab/g/sub/proj.svg');
    expect(await badge.text()).toBe(countBadge(2));
  });
});

describe('ingest validation', () => {
  it('rejects extra keys, big batches, bad tokens, host mismatch', async () => {
    const extra = { ...ev(31), prompt: 'secret' };
    await mock('api.github.com', '/user', 200, { id: 3 });
    const res = await post([extra], { token: 't-extra' });
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });
    expect(await inSeen(tid(31))).toBeNull();

    const many = await post(Array.from({ length: 201 }, (_, i) => ev(1000 + i)));
    expect(many.status).toBe(400);

    await mock('api.github.com', '/user', 401, {});
    const bad = await post([ev(32)], { token: 't-bad' });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: 'bad_token' });

    const mismatch = await post([ev(33, 'gitlab:9')], { token: 't-extra' });
    expect(await mismatch.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });
  });
});

describe('caching', () => {
  it('reuses token and access for 24h, refetches after', async () => {
    await mock('api.github.com', '/user', 200, { id: 5 });
    await mock('api.github.com', '/repositories/125', 200, {
      id: 125, full_name: 'Cache/Me', permissions: { push: true },
    });
    await post([ev(41, 'github:125')], { token: 't-cache' });
    // within 24h: no mocks registered — any host call fails this test
    const second = await post([ev(42, 'github:125')], { token: 't-cache' });
    expect((await second.json()).counted).toBe(1);

    const stale = Date.now() - 25 * 3600 * 1000;
    await env.DB.prepare('UPDATE tokens SET checked_at = ?').bind(stale).run();
    await env.DB.prepare('UPDATE access SET checked_at = ?').bind(stale).run();
    await mock('api.github.com', '/user', 200, { id: 5 });
    await mock('api.github.com', '/repositories/125', 200, {
      id: 125, full_name: 'Cache/Me', permissions: { push: true },
    });
    const third = await post([ev(43, 'github:125')], { token: 't-cache' });
    expect((await third.json()).counted).toBe(1);
  });
});

describe('gitlab access levels', () => {
  it('access_level 20 is denied', async () => {
    await mock('gitlab.com', '/api/v4/user', 200, { id: 10 });
    await mock('gitlab.com', '/api/v4/projects/301', 200, {
      id: 301, path_with_namespace: 'g/p',
      permissions: { project_access: { access_level: 20 } },
    });
    const res = await post([ev(51, 'gitlab:301')], { token: 'tg-low', host: 'gitlab' });
    expect((await res.json()).denied).toBe(1);
  });
});

describe('p_ projects', () => {
  it('first user owns it, second is denied', async () => {
    const p = 'p_aaaaaaaaaaaaaaaa';
    await mock('api.github.com', '/user', 200, { id: 20 });
    await mock('api.github.com', '/user', 200, { id: 21 });
    const first = await post([ev(61, p)], { token: 't-p1' });
    expect((await first.json()).counted).toBe(1);
    const second = await post([ev(62, p)], { token: 't-p2' });
    expect((await second.json()).denied).toBe(1);
    const badge = await get(`/p/${p}.svg`);
    expect(await badge.text()).toBe(countBadge(1));
  });
});

describe('concurrency', () => {
  it('parallel posts count unique turn_ids once', async () => {
    await mock('api.github.com', '/user', 200, { id: 30 });
    await mock('api.github.com', '/repositories/126', 200, {
      id: 126, full_name: 'Race/Repo', permissions: { push: true },
    });
    // 5 batches of [shared1, shared2, unique] -> 7 unique turn_ids
    const posts = await Promise.all([0, 1, 2, 3, 4].map(i =>
      post([ev(70, 'github:126'), ev(71, 'github:126'), ev(72 + i, 'github:126')], { token: 't-race' }),
    ));
    const bodies = await Promise.all(posts.map(r => r.json()));
    const counted = bodies.reduce((s, b) => s + b.counted, 0);
    expect(counted).toBe(7);
    expect((await project('github:126')).total).toBe(7);
    // racing posts may each make host calls before the first caches them
    await env.DB.prepare('UPDATE __mock_rules SET expect = hits').run();
  });
});

describe('host errors', () => {
  it('500 on access check -> 503, nothing counted or cached', async () => {
    await mock('api.github.com', '/user', 200, { id: 40 });
    await mock('api.github.com', '/repositories/127', 500, {});
    const res = await post([ev(81, 'github:127')], { token: 't-err' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'host_unavailable' });
    expect(await inSeen(tid(81))).toBeNull();
    const access = await env.DB.prepare(
      'SELECT 1 FROM access WHERE project = ?',).bind('github:127').first();
    expect(access).toBeNull();
  });
});
