import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RETENTION_DAYS = 90;
const PRUNE_GRACE_DAYS = 1;
const SIZE_WARN_BYTES = 4_000_000_000; // Headroom before 5 GB included storage.
const SIZE_URGENT_BYTES = 8_000_000_000; // Headroom before the 10 GB database cap.
const MONTHLY_WRITE_WARN_ROWS = 40_000_000; // 80% of 50 million included writes.
const ESTIMATED_BYTES_PER_SEEN = 245; // Runbook estimate: 5.5 GB / 22.5 million rows.
const ESTIMATED_WRITES_PER_EVENT = 8; // Runbook planning midpoint, not billed usage.
const DAY_MS = 24 * 3600 * 1000;

export function query(now = Date.now()) {
  return `SELECT
    (SELECT COUNT(*) FROM counts) AS counts_rows,
    (SELECT COUNT(*) FROM seen) AS seen_rows,
    (SELECT COUNT(*) FROM seen WHERE created_at >= ${now - DAY_MS}) AS seen_last_day,
    (SELECT COUNT(*) FROM seen WHERE created_at < ${now - (RETENTION_DAYS + PRUNE_GRACE_DAYS) * DAY_MS}) AS seen_overdue`;
}

export function report(output) {
  if (!Array.isArray(output) || output.length !== 1 || output[0].success !== true) {
    throw new Error('expected one successful Wrangler d1 execute JSON result');
  }
  const result = output[0];
  const row = result.results?.[0];
  for (const key of ['counts_rows', 'seen_rows', 'seen_last_day', 'seen_overdue']) {
    if (!Number.isSafeInteger(row?.[key]) || row[key] < 0) throw new Error(`invalid ${key}`);
  }
  const lines = [];
  const check = (warn, text) => lines.push(`${warn ? 'WARN' : 'OK'} ${text}`);
  check(false, `counts rows: ${row.counts_rows}; seen rows: ${row.seen_rows}`);
  const projectedRows = row.seen_last_day * RETENTION_DAYS;
  const projectedBytes = projectedRows * ESTIMATED_BYTES_PER_SEEN;
  check(projectedBytes >= SIZE_WARN_BYTES,
    `seen growth: ${row.seen_last_day} new rows in trailing 24h; ${RETENTION_DAYS}-day steady-state estimate: ${projectedRows} rows / ${(projectedBytes / 1e9).toFixed(2)} GB (dedupe only); lower retention or global cap if sustained`);
  check(row.seen_overdue > 0,
    `seen older than ${RETENTION_DAYS + PRUNE_GRACE_DAYS} days: ${row.seen_overdue}; check hourly pruning before lowering retention`);
  const size = result.meta?.size_after;
  if (!Number.isSafeInteger(size) || size < 0) {
    check(true, 'database size unavailable; inspect wrangler d1 info <database> --json or the D1 dashboard');
  } else {
    check(size >= SIZE_WARN_BYTES,
      `database size: ${(size / 1e9).toFixed(2)} GB; warn at 4 GB, included 5 GB, urgent 8 GB, cap 10 GB; ${size >= SIZE_URGENT_BYTES ? 'urgent: lower global cap and plan sharding' : 'lower retention/global cap or change dedupe encoding if growing'}`);
  }
  const monthlyWrites = row.seen_last_day * ESTIMATED_WRITES_PER_EVENT * 30;
  check(monthlyWrites >= MONTHLY_WRITE_WARN_ROWS,
    `estimated write rows / 30 days: ${monthlyWrites} (${ESTIMATED_WRITES_PER_EVENT} per new event); warn at ${MONTHLY_WRITE_WARN_ROWS}; verify billed writes in D1 dashboard and lower global cap`);
  return lines;
}

function main() {
  const args = process.argv.slice(2);
  let output;
  if (args.length === 2 && args[0] === '--json') {
    const input = args[1] === '-' || args[1] === '/dev/stdin' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(args[1], 'utf8');
    output = JSON.parse(input);
  } else if (args.length === 2 && !args[0].startsWith('-') && ['--local', '--remote'].includes(args[1])) {
    const cwd = fileURLToPath(new URL('../server/', import.meta.url));
    output = JSON.parse(execFileSync(process.execPath, [
      fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)),
      'd1', 'execute', args[0], args[1], '--json', '--command', query(),
    ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
  } else {
    throw new Error('usage: node scripts/check-d1.mjs <database> --local|--remote OR --json <execute-output.json>');
  }
  const lines = report(output);
  for (const line of lines) console.log(line);
  process.exitCode = lines.some(line => line.startsWith('WARN')) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`WARN D1 check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
