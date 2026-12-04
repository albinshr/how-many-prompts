// Badge generator for the chosen design (F · Two-tone bubble).
// Renders shields.io-compatible SVG badges to svg/. Node only, no deps.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)));
const SVG_DIR = join(OUT, 'svg');
mkdirSync(SVG_DIR, { recursive: true });

// ---- Verdana advance widths (units / 2048) -------------------------------
const W = {
  a: 1229, b: 1276, c: 1067, d: 1276, e: 1220, f: 720, g: 1276, h: 1296,
  i: 562, j: 676, k: 1190, l: 562, m: 1992, n: 1296, o: 1243, p: 1276,
  q: 1276, r: 874, s: 1067, t: 807, u: 1296, v: 1190, w: 1640, x: 1190,
  y: 1190, z: 1067,
  A: 1401, B: 1405, C: 1430, D: 1577, E: 1294, F: 1178, G: 1587, H: 1540,
  I: 862, J: 919, K: 1407, L: 1141, M: 1720, N: 1532, O: 1612, P: 1235,
  Q: 1612, R: 1431, S: 1393, T: 1251, U: 1499, V: 1401, W: 2025, X: 1403,
  Y: 1251, Z: 1403,
  ' ': 720, '.': 745,
};
for (let d = 0; d <= 9; d++) W[String(d)] = 1303;
const FALLBACK = 1250;

export function textWidth(text, { size = 11, bold = false, spacing = 0 } = {}) {
  let units = 0;
  for (const ch of text) units += W[ch] ?? FALLBACK;
  let px = (units * size) / 2048;
  if (bold) px *= 1.1;
  px += spacing * text.length;
  return Math.ceil(px * 10) / 10;
}

export function formatCount(n) {
  if (n < 1000) return String(n);
  if (n < 10000) {
    const v = Math.floor(n / 100) / 10;
    return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + 'k';
  }
  if (n < 1e6) return Math.floor(n / 1000) + 'k';
  const v = Math.floor(n / 1e5) / 10;
  return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + 'M';
}

// ---- Icon (14x14): white bubble, chevron knocked out in labelColor --------
function iconSvg(labelColor) {
  return `<path fill="#fff" d="M3 2.5h8a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2H7.2L4.5 13.2V11H3a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2z"/><path fill="none" stroke="${labelColor}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M5.2 5l2.1 1.75L5.2 8.5"/>`;
}

// ---- Renderer -------------------------------------------------------------
const STYLES = {
  flat: {
    h: 20, rx: 3, pad: 6, size: 11, upper: false, spacing: 0,
    iconX: 5, iconGap: 3, boldValue: false, shadow: true, gradient: true,
  },
  'flat-square': {
    h: 20, rx: 0, pad: 6, size: 11, upper: false, spacing: 0,
    iconX: 5, iconGap: 3, boldValue: false, shadow: false, gradient: false,
  },
  'for-the-badge': {
    h: 28, rx: 0, pad: 9, size: 10, upper: true, spacing: 1.25,
    iconX: 9, iconGap: 4, boldValue: true, shadow: false, gradient: false,
  },
};

export function badge({
  label, value, labelColor = '#4A2AA8', color = '#6E44FF', style = 'flat',
}) {
  const s = STYLES[style];
  const labelText = s.upper ? label.toUpperCase() : label;
  const valueText = s.upper ? String(value).toUpperCase() : String(value);
  const labelW = textWidth(labelText, { size: s.size, spacing: s.spacing });
  const valueW = textWidth(valueText, { size: s.size, bold: s.boldValue, spacing: s.spacing });

  const iconBlock = 14 + s.iconGap;
  const lw = r1(s.pad + iconBlock + labelW + s.pad);
  const vw = r1(s.pad + valueW + s.pad);
  const totalW = r1(lw + vw);

  const ty = s.h === 20 ? 14.5 : 19; // baseline
  const iconY = (s.h - 14) / 2;

  const labelX = s.iconX + 14 + s.iconGap;
  const valueX = r1(lw + s.pad);
  const title = `${label}: ${value}`;

  let defs = '';
  let overlay = '';
  if (s.rx > 0) {
    defs += `<clipPath id="r"><rect width="${totalW}" height="${s.h}" rx="${s.rx}" fill="#fff"/></clipPath>`;
  }
  if (s.gradient) {
    defs += `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>`;
    overlay = `<rect width="${totalW}" height="${s.h}" fill="url(#s)"/>`;
  }

  const text = (x, str, w) =>
    (s.shadow
      ? `<text x="${r1(x)}" y="${ty + 1}" fill="#010101" fill-opacity=".3" textLength="${r1(w)}">${str}</text>`
      : '') +
    `<text x="${r1(x)}" y="${ty}" fill="#fff" textLength="${r1(w)}">${str}</text>`;

  const groupOpen = s.rx > 0 ? `<g clip-path="url(#r)">` : '<g>';
  const labelSpacing = s.spacing ? ` letter-spacing="${s.spacing}"` : '';
  const valueWeight = s.boldValue ? ' font-weight="bold"' : '';
  const font = `font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${s.size}"`;

  const iconEl = `<g transform="translate(${s.iconX} ${iconY})">${iconSvg(labelColor)}</g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${s.h}" role="img" aria-label="${esc(title)}"><title>${esc(title)}</title>${defs ? `<defs>${defs}</defs>` : ''}${groupOpen}<rect width="${lw}" height="${s.h}" fill="${labelColor}"/><rect x="${lw}" width="${vw}" height="${s.h}" fill="${color}"/>${overlay}</g>${iconEl}<g ${font}><g${labelSpacing}>${text(labelX, esc(labelText), labelW)}</g><g${labelSpacing}${valueWeight}>${text(valueX, esc(valueText), valueW)}</g></g></svg>`;
}

const r1 = n => Math.round(n * 10) / 10;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---- F · Two-tone bubble --------------------------------------------------
const STYLES_LIST = ['flat', 'flat-square', 'for-the-badge'];
const STATES = ['7', '342', '1.2k', '48k', '1.3M', 'not tracked'];
const GREY = '#9f9f9f';

const files = [];
function emit(name, svg) {
  writeFileSync(join(SVG_DIR, name), svg);
  files.push(name);
}

for (const style of STYLES_LIST) {
  emit(`F-${style}-1.2k.svg`, badge({ label: 'prompts', value: '1.2k', style }));
}
for (const st of STATES) {
  const notTracked = st === 'not tracked';
  emit(`F-flat-${notTracked ? 'not-tracked' : st}.svg`, badge({
    label: 'prompts', value: st,
    color: notTracked ? GREY : '#6E44FF', style: 'flat',
  }));
}

// ---- Self-check -----------------------------------------------------------
for (const n of [1299, 3000, 48999, 1349999, 999, 999999, 1e6]) {
  console.log(`formatCount(${n}) = ${formatCount(n)}`);
}
console.log(`wrote ${files.length} svgs`);
