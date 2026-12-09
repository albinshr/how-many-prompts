import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { query, report } from './check-d1.mjs';

const sample = (row = {}, meta = { size_after: 100_000 }) => [{
  success: true,
  results: [{ counts_rows: 12, seen_rows: 100, seen_last_day: 10, seen_overdue: 0, ...row }],
  meta,
}];

test('formats Wrangler execute JSON and estimates retention growth and writes', () => {
  const lines = report(JSON.parse(JSON.stringify(sample())));
  assert.ok(lines.every(line => line.startsWith('OK')));
  assert.match(lines[0], /counts rows: 12; seen rows: 100/);
  assert.match(lines[1], /900 rows/);
  assert.match(lines[4], /2100 .*7 per new event/);
});

test('warns at storage boundaries and escalates before hard cap', () => {
  assert.match(report(sample({}, { size_after: 4_000_000_000 }))[3], /^WARN/);
  assert.match(report(sample({}, { size_after: 8_000_000_000 }))[3], /WARN.*urgent: lower global cap/);
});

test('warns for sustained growth, estimated writes, and overdue pruning', () => {
  const lines = report(sample({ seen_rows: 250_000, seen_last_day: 250_000, seen_overdue: 1 }));
  assert.match(lines[1], /^WARN.*22500000 rows \/ 5.51 GB/);
  assert.match(lines[2], /^WARN.*older than 91 days: 1/);
  assert.match(lines[4], /^WARN.*52500000/);
});

test('missing size and malformed results cannot silently pass', () => {
  assert.match(report(sample({}, {}))[3], /^WARN.*size unavailable/);
  for (const input of [[], [{ success: false }], sample({ seen_rows: -1 }), sample({ counts_rows: '12' })]) {
    assert.throws(() => report(input));
  }
});

test('offline CLI exits zero for OK and nonzero for WARN or malformed JSON', () => {
  const script = fileURLToPath(new URL('./check-d1.mjs', import.meta.url));
  for (const [input, status] of [[JSON.stringify(sample()), 0], [JSON.stringify(sample({}, {})), 1], ['invalid', 1]]) {
    const result = spawnSync(process.execPath, [script, '--json', '/dev/stdin'], { input, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout + result.stderr, status === 0 ? /^OK/m : /^WARN/m);
  }
});

test('query only reads aggregate rows and uses insertion time for retention', () => {
  const sql = query(100 * 24 * 3600 * 1000);
  assert.match(sql, /^SELECT/);
  assert.match(sql, /created_at >= 8553600000/);
  assert.match(sql, /created_at < 777600000/);
  assert.doesNotMatch(sql, /INSERT|UPDATE|DELETE|turn_id|user/);
});
