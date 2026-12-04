import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { badge, countBadge, formatCount } from './badge.mjs';

const SVG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'design', 'badge', 'svg');
const svg = name => readFileSync(join(SVG_DIR, name), 'utf8');

test('reference SVGs match renderer output', () => {
  for (const style of ['flat', 'flat-square', 'for-the-badge']) {
    assert.equal(badge({ label: 'prompts', value: '1.2k', style }), svg(`${style}.svg`));
  }
  for (const value of ['7', '342', '48k', '1.3M']) {
    assert.equal(
      badge({ label: 'prompts', value, color: '#6E44FF', style: 'flat' }),
      svg(`count-${value}.svg`),
    );
  }
  assert.equal(countBadge(null), svg('not-tracked.svg'));
  assert.equal(countBadge(1299, 'flat'), svg('flat.svg'));
  assert.equal(countBadge(1349999), svg('count-1.3M.svg'));
  assert.equal(countBadge(1299, 'bogus'), svg('flat.svg'));
  assert.equal(countBadge(1299, 'for-the-badge'), svg('for-the-badge.svg'));
});

test('formatCount', () => {
  const cases = [
    [0, '0'], [7, '7'], [342, '342'], [999, '999'],
    [1000, '1k'], [1099, '1k'], [1100, '1.1k'], [1299, '1.2k'],
    [3000, '3k'], [9999, '9.9k'], [10000, '10k'], [48999, '48k'],
    [999999, '999k'], [1000000, '1M'], [1349999, '1.3M'],
    [1999999, '1.9M'], [12345678, '12.3M'],
  ];
  for (const [n, want] of cases) assert.equal(formatCount(n), want, `formatCount(${n})`);
});

test('formatCount never overstates', () => {
  const bad = [];
  for (let n = 0; n <= 2_000_000; n++) {
    const s = formatCount(n);
    const mult = s.endsWith('M') ? 1e6 : s.endsWith('k') ? 1e3 : 1;
    const parsed = parseFloat(s) * mult;
    if (parsed > n) bad.push([n, s, parsed]);
  }
  assert.deepEqual(bad, []);
});
