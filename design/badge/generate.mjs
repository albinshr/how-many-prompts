// Badge generator for the chosen design: two-tone bubble.
// Renders shields.io-compatible SVG badges to svg/. Node only, no deps.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { badge, formatCount } from '../../shared/badge.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)));
const SVG_DIR = join(OUT, 'svg');
mkdirSync(SVG_DIR, { recursive: true });

// ---- Two-tone bubble ------------------------------------------------------
const STYLES_LIST = ['flat', 'flat-square', 'for-the-badge'];
const STATES = ['7', '342', '48k', '1.3M', 'not tracked'];
const GREY = '#9f9f9f';

const files = [];
function emit(name, svg) {
  writeFileSync(join(SVG_DIR, name), svg);
  files.push(name);
}

for (const style of STYLES_LIST) {
  emit(`${style}.svg`, badge({ label: 'prompts', value: '1.2k', style }));
}
for (const st of STATES) {
  const notTracked = st === 'not tracked';
  emit(notTracked ? 'not-tracked.svg' : `count-${st}.svg`, badge({
    label: 'prompts', value: st,
    color: notTracked ? GREY : '#6E44FF', style: 'flat',
  }));
}

// ---- Self-check -----------------------------------------------------------
for (const n of [1299, 3000, 48999, 1349999, 999, 999999, 1e6]) {
  console.log(`formatCount(${n}) = ${formatCount(n)}`);
}
console.log(`wrote ${files.length} svgs`);
