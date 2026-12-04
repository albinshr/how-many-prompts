import { env, applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, afterEach, expect } from 'vitest';

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare(
      'CREATE TABLE __mock_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, status INTEGER, body TEXT, expect INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0)',
    ),
    env.DB.prepare('CREATE TABLE __mock_log (key TEXT, ok INTEGER NOT NULL)'),
  ]);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM __mock_rules'),
    env.DB.prepare('DELETE FROM __mock_log'),
  ]);
});

afterEach(async () => {
  const { results: missed } = await env.DB.prepare(
    'SELECT key FROM __mock_log WHERE ok = 0',
  ).all();
  const { results: pending } = await env.DB.prepare(
    'SELECT key, expect, hits FROM __mock_rules WHERE hits != expect',
  ).all();
  expect(missed, `unexpected outbound calls: ${JSON.stringify(missed.map(r => r.key))}`).toEqual([]);
  expect(pending, `unconsumed mocks: ${JSON.stringify(pending.map(r => r.key))}`).toEqual([]);
});
