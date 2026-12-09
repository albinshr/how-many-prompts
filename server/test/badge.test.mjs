import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { countBadge } from '../../shared/badge.mjs';
import worker, { pruneStorage } from '../src/index.mjs';
import notTrackedSvg from '../../design/badge/svg/not-tracked.svg?raw';

// Register an outbound mock: a GET to api.github.com + path replies status + JSON body.
const mock = (path, status, body, times = 1) =>
  env.DB.prepare('INSERT INTO __mock_rules(key,status,body,expect) VALUES (?,?,?,?)')
    .bind(`GET api.github.com${path}`, status, JSON.stringify(body), times).run();

const sha512hex = async text => {
  const buf = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
};
const tid = n => String(n).padStart(64, '0');
const ev = (n, project = 'github:123', agent = 'claude-code') => ({
  project, agent, turn_id: tid(n), ts: '2026-12-01T10:00:00Z',
});

function post(events, { token = 'tok' } = {}) {
  return SELF.fetch('https://x/api/events', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ events }),
  });
}

const get = path => SELF.fetch(`https://x${path}`);
const project = id => env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first();
const inSeen = t => env.DB.prepare('SELECT 1 FROM seen WHERE turn_id = ?').bind(t).first();

describe('badges', () => {
  it('unknown repo renders not-tracked', async () => {
    await mock('/repos/ghost/missing', 404, {});
    const res = await get('/github/ghost/missing.svg');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(notTrackedSvg);
  });

  it('cache keys ignore junk query parameters', async () => {
    await mock('/repos/ghost/cache-test', 404, {});
    const first = await get('/github/ghost/cache-test.svg');
    expect(first.status).toBe(200);
    const second = await get('/github/ghost/cache-test.svg?x=cache-bypass-attempt');
    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
    expect(await second.text()).toBe(notTrackedSvg);
  });

  it('cache hits restore the intended browser TTL after zone rewriting', async () => {
    await caches.default.put(
      'https://x/github/ghost/header-rewrite.svg?style=flat',
      new Response(notTrackedSvg, {
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=14400, s-maxage=60',
        },
      }),
    );
    const res = await get('/github/ghost/header-rewrite.svg');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
    expect(await res.text()).toBe(notTrackedSvg);
  });

  it('badge shows the counted total (case-insensitive name)', async () => {
    await mock('/user', 200, { id: 1, login: 'octocat' });
    await mock('/repositories/123', 200, {
      id: 123, full_name: 'Owner/Repo', private: false, permissions: { push: true },
    });
    const res = await post([ev(1), ev(2), ev(3)], { token: 't-ingest' });
    expect(await res.json()).toEqual({ counted: 3, duplicate: 0, denied: 0, invalid: 0 });
    const storedCount = await env.DB.prepare('SELECT n FROM counts WHERE project = ?').bind('github:123').first();
    expect(storedCount.n).toBe(3);

    const badge = await get('/github/owner/repo.svg');
    expect(await badge.text()).toBe(countBadge(3));

    const page = await get('/github/owner/repo');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('3 prompts');
  });

  it('dedupes re-posted and in-batch turn_ids', async () => {
    const again = await post([ev(1), ev(2), ev(3)], { token: 't-ingest' });
    expect(await again.json()).toEqual({ counted: 0, duplicate: 3, denied: 0, invalid: 0 });
    const twice = await post([ev(4), ev(4)], { token: 't-ingest' });
    expect(await twice.json()).toEqual({ counted: 1, duplicate: 1, denied: 0, invalid: 0 });
  });

  it('denies without push access and does not mark seen', async () => {
    await mock('/user', 200, { id: 2 });
    await mock('/repositories/124', 200, {
      id: 124, full_name: 'No/Push', private: false, permissions: {},
    });
    const res = await post([ev(11, 'github:124')], { token: 't-nopush' });
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 1, invalid: 0 });
    expect(await inSeen(tid(11))).toBeNull();
    expect((await project('github:124')).total).toBe(0);
  });

  it('denies private repositories and does not store their names', async () => {
    await mock('/user', 200, { id: 4 });
    await mock('/repositories/130', 200, {
      id: 130, full_name: 'Secret/Repo', private: true, permissions: { push: true },
    });
    const res = await post([ev(12, 'github:130')], { token: 't-private' });
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 1, invalid: 0 });
    expect(await inSeen(tid(12))).toBeNull();
    expect(await project('github:130')).toBeNull();
  });

  it('rename: badge resolves canonical name to stored id without flip-flopping', async () => {
    await env.DB.prepare(
      'INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)',
    ).bind('github:555', 'o/name', 'github:o/name', 42, Date.now()).run();
    await mock('/repos/n/name', 200, { id: 555, full_name: 'N/Name', private: false });
    const res = await get('/github/n/name.svg');
    expect(await res.text()).toBe(countBadge(42));
    expect((await project('github:555')).name_lc).toBe('github:n/name');

    await mock('/repos/o/name', 200, { id: 555, full_name: 'N/Name', private: false });
    const old = await get('/github/o/name.svg');
    expect(await old.text()).toBe(countBadge(42));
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
    expect(bogus.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(bogus.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    expect(bogus.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(await bogus.text()).toBe(countBadge(3000));
  });

  it('impossible GitHub paths render not-tracked without a GitHub lookup', async () => {
    const res = await get('/github/not%20valid/ok.svg');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(notTrackedSvg);
  });

  it('HEAD populates the badge cache for a later GET', async () => {
    await mock('/repos/head/cache', 404, {});
    const head = await SELF.fetch('https://x/github/head/cache.svg', { method: 'HEAD' });
    expect(head.status).toBe(200);
    const res = await get('/github/head/cache.svg');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(notTrackedSvg);
  });
});

describe('ingest validation', () => {
  it('rejects expired events after dedupe cleanup without changing permanent totals', async () => {
    const now = Date.now();
    const ts = new Date(now - 91 * 86400000).toISOString();
    await mock('/user', 200, { id: 9301 });
    await env.DB.batch([
      env.DB.prepare('INSERT INTO projects(id,name,name_lc,total,updated_at) VALUES (?,?,?,?,?)')
        .bind('github:9301', 'o/permanent', 'github:o/permanent', 7, now),
      env.DB.prepare('INSERT INTO counts(project,day,agent,n) VALUES (?,?,?,?)')
        .bind('github:9301', ts.slice(0, 10), 'codex', 7),
      env.DB.prepare('INSERT INTO seen(turn_id,created_at) VALUES (?,?)').bind(tid(9301), Date.parse(ts)),
    ]);
    await pruneStorage(env, now);
    expect(await inSeen(tid(9301))).toBeNull();

    const res = await post([{ ...ev(9301, 'github:9301', 'codex'), ts }], { token: 't-expired' });
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });
    expect((await project('github:9301')).total).toBe(7);
    const count = await env.DB.prepare('SELECT SUM(n) n FROM counts WHERE project = ?').bind('github:9301').first();
    expect(count.n).toBe(7);
  });

  it('accepts queued events inside the retention window and protects future clock skew', async () => {
    const now = Date.now();
    const future = now + 12 * 3600000;
    await mock('/user', 200, { id: 9302 });
    await mock('/repositories/9302', 200, {
      id: 9302, full_name: 'o/queued', private: false, permissions: { push: true },
    });
    const res = await post([
      { ...ev(9302, 'github:9302'), ts: new Date(now - 89 * 86400000 + 60000).toISOString() },
      { ...ev(9303, 'github:9302'), ts: new Date(future).toISOString() },
      { ...ev(9306, 'github:9302'), ts: new Date(now - 89 * 86400000 - 60000).toISOString() },
      { ...ev(9307, 'github:9302'), ts: new Date(now + 86400000 + 60000).toISOString() },
    ], { token: 't-queued' });
    expect(await res.json()).toEqual({ counted: 2, duplicate: 0, denied: 0, invalid: 2 });
    const seen = await env.DB.prepare('SELECT created_at FROM seen WHERE turn_id = ?').bind(tid(9303)).first();
    expect(future + 89 * 86400000).toBeLessThan(seen.created_at + 90 * 86400000);
    await pruneStorage(env, now + 90 * 86400000 + 60000);
    expect(await inSeen(tid(9303))).toBeNull();
    expect((await project('github:9302')).total).toBe(2);
  });

  it('counts concurrent retries once across project and agent totals', async () => {
    await mock('/user', 200, { id: 9304 });
    await mock('/repositories/9304', 200, {
      id: 9304, full_name: 'o/concurrent', private: false, permissions: { push: true },
    });
    const initial = await post([ev(9304, 'github:9304')], { token: 't-concurrent' });
    expect((await initial.json()).counted).toBe(1);
    const results = await Promise.all(Array.from({ length: 4 }, async () => {
      const res = await post([ev(9305, 'github:9304'), ev(9305, 'github:9304')], { token: 't-concurrent' });
      expect(res.status).toBe(200);
      return res.json();
    }));
    expect(results.reduce((n, r) => n + r.counted, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.duplicate, 0)).toBe(7);
    expect((await project('github:9304')).total).toBe(2);
    const count = await env.DB.prepare('SELECT SUM(n) n FROM counts WHERE project = ?').bind('github:9304').first();
    expect(count.n).toBe(2);
  });

  it('rolls back counts and dedupe together when an ingest transaction fails', async () => {
    await mock('/user', 200, { id: 9308 });
    await mock('/repositories/9308', 200, {
      id: 9308, full_name: 'o/atomic', private: false, permissions: { push: true },
    });
    const event = ev(9308, 'github:9308');
    const request = new Request('https://x/api/events', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-atomic', 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [event] }),
    });
    const DB = {
      prepare: sql => env.DB.prepare(sql),
      batch: statements => env.DB.batch(statements.length === 3
        ? [...statements, env.DB.prepare('INSERT INTO seen(turn_id,created_at) VALUES (?,NULL)').bind(tid(9309))]
        : statements),
    };
    await expect(worker.fetch(request, { ...env, DB }, {})).rejects.toThrow();
    expect((await project('github:9308')).total).toBe(0);
    expect(await inSeen(event.turn_id)).toBeNull();
    const count = await env.DB.prepare('SELECT COUNT(*) n FROM counts WHERE project = ?').bind(event.project).first();
    expect(count.n).toBe(0);
    const retry = await post([event], { token: 't-atomic' });
    expect(await retry.json()).toEqual({ counted: 1, duplicate: 0, denied: 0, invalid: 0 });
    expect((await project(event.project)).total).toBe(1);
  });

  it('rejects extra keys, big batches, bad tokens, bad projects', async () => {
    const extra = { ...ev(31), prompt: 'secret' };
    await mock('/user', 200, { id: 3 });
    const res = await post([extra], { token: 't-extra' });
    expect(await res.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });
    expect(await inSeen(tid(31))).toBeNull();

    const many = await post(Array.from({ length: 201 }, (_, i) => ev(1000 + i)));
    expect(many.status).toBe(400);

    await mock('/user', 401, {});
    const bad = await post([ev(32)], { token: 't-bad' });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: 'bad_token' });

    const wrongHost = await post([ev(33, 'gitlab:9')], { token: 't-extra' });
    expect(await wrongHost.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });

    const leadingZero = await post([ev(36, 'github:000123')], { token: 't-extra' });
    expect(await leadingZero.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });
  });

  it('rejects non-ISO timestamps and oversized bodies', async () => {
    await mock('/user', 200, { id: 31 });
    const badDate = await post([{ ...ev(34), ts: '12/01/2026' }], { token: 't-date' });
    expect(await badDate.json()).toEqual({ counted: 0, duplicate: 0, denied: 0, invalid: 1 });
    expect(await inSeen(tid(34))).toBeNull();

    const huge = await SELF.fetch('https://x/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t-date' },
      body: JSON.stringify({ events: [ev(35)], pad: 'x'.repeat(100_000) }),
    });
    expect(huge.status).toBe(413);
    expect(await huge.json()).toEqual({ error: 'body_too_large' });
    expect(huge.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(huge.headers.get('Cache-Control')).toBe('no-store');
  });

  it('rejects plaintext non-loopback ingest before reading credentials', async () => {
    const res = await SELF.fetch('http://example.com/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t-plaintext' },
      body: JSON.stringify({ events: [ev(36)] }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'https_required' });
  });
});

describe('ingest abuse controls', () => {
  it('rejects batches spanning more than five projects before host calls', async () => {
    const events = Array.from({ length: 6 }, (_, i) => ev(200 + i, `github:${2000 + i}`));
    const res = await post(events, { token: 't-many-projects' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_events' });
  });

  it('caps accepted events per user per UTC day and keeps rejected events unseen', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare('INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?)')
      .bind('github:51', today, 1998).run();
    await mock('/user', 200, { id: 51 });
    await mock('/repositories/131', 200, {
      id: 131, full_name: 'Capped/Repo', private: false, permissions: { push: true },
    });

    const first = await post([ev(91, 'github:131'), ev(92, 'github:131')], { token: 't-cap' });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ counted: 2, duplicate: 0, denied: 0, invalid: 0 });
    const usage = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('github:51', today).first();
    expect(usage.n).toBe(2000);

    const second = await post([ev(93, 'github:131')], { token: 't-cap' });
    expect(second.status).toBe(429);
    const body = await second.json();
    expect(body.error).toBe('rate_limited');
    expect(body.retry_after).toBeGreaterThan(0);
    expect(second.headers.get('Retry-After')).toBe(String(body.retry_after));
    expect(await inSeen(tid(93))).toBeNull();
    const after = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('github:51', today).first();
    expect(after.n).toBe(2000);

    const unchecked = await post([ev(94, 'github:999')], { token: 't-cap' });
    expect(unchecked.status).toBe(429);
  });

  it('caps accepted events globally per UTC day', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      'INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?) ON CONFLICT(user,day) DO UPDATE SET n = excluded.n',
    ).bind('*', today, 249998).run();
    await mock('/user', 200, { id: 52 });
    await mock('/repositories/132', 200, {
      id: 132, full_name: 'Global/Cap', private: false, permissions: { push: true },
    });

    const first = await post([ev(301, 'github:132'), ev(302, 'github:132')], { token: 't-global-cap' });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ counted: 2, duplicate: 0, denied: 0, invalid: 0 });

    const second = await post([ev(303, 'github:132')], { token: 't-global-cap' });
    expect(second.status).toBe(429);
    expect(await inSeen(tid(303))).toBeNull();
    const globalUsage = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('*', today).first();
    expect(globalUsage.n).toBe(250000);
    await env.DB.prepare('UPDATE ingest_usage SET n = 0 WHERE user = ? AND day = ?').bind('*', today).run();
  });

  it('does not increment the other quota when one cap rejects a batch', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const globalBefore = (await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('*', today).first())?.n ?? 0;
    await env.DB.prepare('INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?)')
      .bind('github:53', today, 1999).run();
    await mock('/user', 200, { id: 53 });
    await mock('/repositories/133', 200, {
      id: 133, full_name: 'User/CapLeak', private: false, permissions: { push: true },
    });

    const userLimited = await post([ev(311, 'github:133'), ev(312, 'github:133')], { token: 't-user-cap-leak' });
    expect(userLimited.status).toBe(429);
    const userUsage = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('github:53', today).first();
    const globalAfterUserLimit = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('*', today).first();
    expect(userUsage.n).toBe(1999);
    expect(globalAfterUserLimit?.n ?? 0).toBe(globalBefore);

    await env.DB.prepare(
      'INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?) ON CONFLICT(user,day) DO UPDATE SET n = excluded.n',
    ).bind('*', today, 249999).run();
    await mock('/user', 200, { id: 54 });
    await mock('/repositories/134', 200, {
      id: 134, full_name: 'Global/CapLeak', private: false, permissions: { push: true },
    });

    const globalLimited = await post([ev(313, 'github:134'), ev(314, 'github:134')], { token: 't-global-cap-leak' });
    expect(globalLimited.status).toBe(429);
    const leakedUser = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('github:54', today).first();
    const globalAfterGlobalLimit = await env.DB.prepare('SELECT n FROM ingest_usage WHERE user = ? AND day = ?')
      .bind('*', today).first();
    expect(leakedUser).toBeNull();
    expect(globalAfterGlobalLimit.n).toBe(249999);
    await env.DB.prepare('UPDATE ingest_usage SET n = ? WHERE user = ? AND day = ?')
      .bind(globalBefore, '*', today).run();
  });
});

describe('caching', () => {
  it('reuses token and access for 24h, refetches after', async () => {
    await mock('/user', 200, { id: 5 });
    await mock('/repositories/125', 200, {
      id: 125, full_name: 'Cache/Me', private: false, permissions: { push: true },
    });
    await post([ev(41, 'github:125')], { token: 't-cache' });
    const hash = await sha512hex('t-cache');
    expect(hash).toHaveLength(128);
    expect(await env.DB.prepare('SELECT user, valid FROM tokens WHERE hash = ?').bind(hash).first())
      .toMatchObject({ user: 'github:5', valid: 1 });
    const legacy = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('t-cache'));
    const legacyHash = [...new Uint8Array(legacy)].map(b => b.toString(16).padStart(2, '0')).join('');
    expect(await env.DB.prepare('SELECT 1 FROM tokens WHERE hash IN (?,?)').bind('t-cache', legacyHash).first()).toBeNull();
    // within 24h: no mocks registered — any host call fails this test
    const second = await post([ev(42, 'github:125')], { token: 't-cache' });
    expect((await second.json()).counted).toBe(1);

    const stale = Date.now() - 25 * 3600 * 1000;
    await env.DB.prepare('UPDATE tokens SET checked_at = ?').bind(stale).run();
    await env.DB.prepare('UPDATE access SET checked_at = ?').bind(stale).run();
    await mock('/user', 200, { id: 5 });
    await mock('/repositories/125', 200, {
      id: 125, full_name: 'Cache/Me', private: false, permissions: { push: true },
    });
    const third = await post([ev(43, 'github:125')], { token: 't-cache' });
    expect((await third.json()).counted).toBe(1);
  });

  it('revalidates tokens instead of trusting legacy SHA-256 cache entries', async () => {
    const token = 't-legacy-cache';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const legacyHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO tokens(hash,user,valid,checked_at) VALUES (?,?,1,?)')
      .bind(legacyHash, 'github:999', Date.now()).run();
    await mock('/user', 200, { id: 56 });
    const res = await post([{}], { token });
    expect(res.status).toBe(200);
    const hash = await sha512hex(token);
    expect(await env.DB.prepare('SELECT user, valid FROM tokens WHERE hash = ?').bind(hash).first())
      .toMatchObject({ user: 'github:56', valid: 1 });
    expect(await env.DB.prepare('SELECT user FROM tokens WHERE hash = ?').bind(legacyHash).first())
      .toMatchObject({ user: 'github:999' });
  });

  it('negative-caches invalid tokens for 30 minutes without GitHub fanout', async () => {
    const hash = await sha512hex('t-revoked');
    await mock('/user', 401, {});
    const first = await post([ev(44)], { token: 't-revoked' });
    expect(first.status).toBe(401);
    expect(await env.DB.prepare('SELECT 1 FROM tokens WHERE hash = ?').bind('t-revoked').first()).toBeNull();

    const second = await post([ev(45)], { token: 't-revoked' });
    expect(second.status).toBe(401);
    const cached = await env.DB.prepare('SELECT user, valid FROM tokens WHERE hash = ?').bind(hash).first();
    expect(cached).toMatchObject({ user: '', valid: 0 });

    const nearlyStale = Date.now() - 29 * 60 * 1000;
    await env.DB.prepare('UPDATE tokens SET checked_at = ? WHERE hash = ?').bind(nearlyStale, hash).run();
    const third = await post([ev(46)], { token: 't-revoked' });
    expect(third.status).toBe(401);

    const stale = Date.now() - 31 * 60 * 1000;
    await env.DB.prepare('UPDATE tokens SET checked_at = ? WHERE hash = ?').bind(stale, hash).run();
    await mock('/user', 401, {});
    const fourth = await post([ev(47)], { token: 't-revoked' });
    expect(fourth.status).toBe(401);

    await env.DB.prepare('UPDATE tokens SET checked_at = ? WHERE hash = ?').bind(stale, hash).run();
    await mock('/user', 200, { id: 55 });
    await mock('/repositories/123', 200, {
      id: 123, full_name: 'Valid/Again', private: false, permissions: { push: true },
    });
    const fifth = await post([ev(48)], { token: 't-revoked' });
    expect(fifth.status).toBe(200);
    const validAgain = await env.DB.prepare('SELECT user, valid FROM tokens WHERE hash = ?').bind(hash).first();
    expect(validAgain).toMatchObject({ user: 'github:55', valid: 1 });
  });

  it('treats GitHub 403 identity failures as host errors without caching', async () => {
    await mock('/user', 403, {});
    const res = await post([ev(49)], { token: 't-locked' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'host_unavailable' });
    const hash = await sha512hex('t-locked');
    expect(await env.DB.prepare('SELECT 1 FROM tokens WHERE hash = ?').bind(hash).first()).toBeNull();
  });
});

describe('concurrency', () => {
  it('parallel posts count unique turn_ids once', async () => {
    await mock('/user', 200, { id: 30 });
    await mock('/repositories/126', 200, {
      id: 126, full_name: 'Race/Repo', private: false, permissions: { push: true },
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
  it.each([403, 500])('%i on access check -> 503, nothing counted or cached', async status => {
    await mock('/user', 200, { id: 40 });
    await mock('/repositories/127', status, {});
    const res = await post([ev(status === 403 ? 81 : 82, 'github:127')], { token: `t-err-${status}` });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'host_unavailable' });
    expect(await inSeen(tid(status === 403 ? 81 : 82))).toBeNull();
    const access = await env.DB.prepare(
      'SELECT 1 FROM access WHERE project = ?',).bind('github:127').first();
    expect(access).toBeNull();
  });
});

describe('storage retention', () => {
  it('prunes stale dedupe, auth cache, and rate-limit rows only', async () => {
    const now = Date.now();
    const staleSeen = now - 91 * 24 * 3600 * 1000;
    const staleCache = now - 25 * 3600 * 1000;
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = new Date(now - 24 * 3600 * 1000).toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare('INSERT INTO seen(turn_id,created_at) VALUES (?,?)').bind('stale-seen', staleSeen),
      env.DB.prepare('INSERT INTO seen(turn_id,created_at) VALUES (?,?)').bind('fresh-seen', now),
      env.DB.prepare('INSERT INTO tokens(hash,user,checked_at) VALUES (?,?,?)').bind('stale-token', 'github:u', staleCache),
      env.DB.prepare('INSERT INTO tokens(hash,user,checked_at) VALUES (?,?,?)').bind('fresh-token', 'github:u', now),
      env.DB.prepare('INSERT INTO tokens(hash,user,valid,checked_at) VALUES (?,?,?,?)').bind('stale-invalid-token', '', 0, now - 31 * 60 * 1000),
      env.DB.prepare('INSERT INTO tokens(hash,user,valid,checked_at) VALUES (?,?,?,?)').bind('fresh-invalid-token', '', 0, now),
      env.DB.prepare('INSERT INTO access(user,project,ok,checked_at) VALUES (?,?,?,?)').bind('github:u', 'github:stale', 1, staleCache),
      env.DB.prepare('INSERT INTO access(user,project,ok,checked_at) VALUES (?,?,?,?)').bind('github:u', 'github:fresh', 1, now),
      env.DB.prepare('INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?)').bind('github:u', yesterday, 10),
      env.DB.prepare('INSERT INTO ingest_usage(user,day,n) VALUES (?,?,?)').bind('github:u', today, 20),
    ]);

    await env.DB.prepare(
      "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 1005) INSERT INTO seen(turn_id,created_at) SELECT 'bulk-' || x, ? FROM seq",
    ).bind(staleSeen).run();

    await pruneStorage(env, now);

    const seen = await env.DB.prepare("SELECT turn_id FROM seen WHERE turn_id IN ('stale-seen','fresh-seen')").all();
    const staleBulk = await env.DB.prepare("SELECT COUNT(*) AS n FROM seen WHERE turn_id LIKE 'bulk-%'").first();
    expect(staleBulk.n).toBe(0);
    const tokens = await env.DB.prepare("SELECT hash FROM tokens WHERE hash IN ('stale-token','fresh-token','stale-invalid-token','fresh-invalid-token') ORDER BY hash").all();
    const accessRows = await env.DB.prepare("SELECT project FROM access WHERE project IN ('github:stale','github:fresh')").all();
    const usage = await env.DB.prepare('SELECT day, n FROM ingest_usage WHERE user = ?').bind('github:u').all();
    expect(seen.results.map(r => r.turn_id)).toEqual(['fresh-seen']);
    expect(tokens.results.map(r => r.hash)).toEqual(['fresh-invalid-token', 'fresh-token']);
    expect(accessRows.results.map(r => r.project)).toEqual(['github:fresh']);
    expect(usage.results).toEqual([{ day: today, n: 20 }]);
  });
});
