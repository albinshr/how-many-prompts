import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tokenCacheHash } from './load-test-staging.mjs';

test('staging identity cache keys use the server SHA-512 format', async () => {
  const token = 'synthetic-staging-token';
  const digest = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(token));
  const expected = Buffer.from(digest).toString('hex');
  assert.equal(tokenCacheHash(token), expected);
  assert.match(tokenCacheHash(token), /^[0-9a-f]{128}$/);
});
