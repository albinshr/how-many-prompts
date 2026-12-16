#!/usr/bin/env node
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

export const tokenCacheHash = token => crypto.createHash('sha512').update(token).digest('hex');

const execFileAsync = promisify(execFile);
const SERVER_DIR = new URL('../server/', import.meta.url).pathname;
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const DAY_MS = 24 * 3600 * 1000;
const AGENTS = ['claude-code', 'codex', 'cursor', 'devin', 'gemini'];
const BATCH_SIZE = 10;
const GLOBAL_DAILY_EVENT_LIMIT = 250_000;
const STAGING_HOST = 'how-many-prompts-staging.howmanyprompts.workers.dev';

function usage() {
  console.log(`Usage: node scripts/load-test-staging.mjs --url URL --events-per-user N [options]

Seed synthetic users/projects in the hmp-staging D1 database, then load-test a staging Worker.
Synthetic identity and access rows are pre-cached, so the test exercises hmp and D1 without calling GitHub.

Required:
  --url URL                    staging workers.dev URL
  --events-per-user N          valid events per synthetic user; multiple of 10, at most 2000

Options:
  --users N                    synthetic installs, each with a distinct user (default 1000)
  --projects N                 synthetic projects (default: users)
  --concurrency N              concurrent ingest requests (default 25)
  --readers N                  concurrent read workers (default 2)
  --read-delay-ms N            delay after each read (default 250)
  --timeout-ms N               per-request timeout (default 30000)
  --reset                      delete staging ingest_usage rows before seeding
  --stale-seen N               insert N expired dedupe rows for later pruning checks
  --dry-run                    validate and print the plan; no network, files, or D1 changes
  --seed-only                  seed and exit without sending load
  --confirm-paid-load          required before shapes that can approach free-tier D1 write limits
  --allow-other-staging-host   allow a non-default staging hostname

Examples:
  node scripts/load-test-staging.mjs --url https://how-many-prompts-staging.howmanyprompts.workers.dev --users 5 --events-per-user 20 --concurrency 2
  node scripts/load-test-staging.mjs --url https://how-many-prompts-staging.howmanyprompts.workers.dev --users 1000 --events-per-user 270 --concurrency 40 --readers 4 --reset --confirm-paid-load --dry-run
`);
}

function parseArgs(argv) {
  const args = {};
  const flags = ['reset', 'seed-only', 'dry-run', 'confirm-paid-load', 'allow-other-staging-host', 'help'];
  const values = ['url', 'users', 'projects', 'events-per-user', 'concurrency', 'readers', 'read-delay-ms', 'timeout-ms', 'stale-seen'];
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const name = key.slice(2);
    if (flags.includes(name)) {
      args[name] = true;
    } else {
      if (!values.includes(name)) throw new Error(`unknown option: ${key}`);
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`missing value for ${key}`);
      args[name] = argv[++i];
    }
  }
  return args;
}

function intArg(args, name, fallback = null) {
  const raw = args[name] ?? fallback;
  if (raw == null) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${name} must be a non-negative integer`);
  return value;
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function chunkRows(rows, size, makeSql) {
  const statements = [];
  for (let i = 0; i < rows.length; i += size) {
    statements.push(`${makeSql(rows.slice(i, i + size))};`);
  }
  return statements;
}

async function wrangler(args, options = {}) {
  return execFileAsync(NPX, ['wrangler', '-c', 'wrangler.staging.toml', ...args], {
    cwd: SERVER_DIR,
    maxBuffer: 20 * 1024 * 1024,
    ...options,
  });
}

async function executeSqlFile(file) {
  await wrangler(['d1', 'execute', 'hmp-staging', '--remote', '--file', file, '--yes']);
}

async function queryOne(sql) {
  const { stdout } = await wrangler(['d1', 'execute', 'hmp-staging', '--remote', '--json', '--command', sql, '--yes']);
  const parsed = JSON.parse(stdout);
  return parsed[0]?.results?.[0] ?? {};
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[index] * 10) / 10;
}

function countStatus(counts, status) {
  return counts[status] ?? 0;
}

function addStatus(counts, status) {
  counts[status] = (counts[status] ?? 0) + 1;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  const baseUrl = args.url?.replace(/\/$/, '');
  const users = intArg(args, 'users', 1000);
  const projectsCount = intArg(args, 'projects', users);
  const eventsPerUser = intArg(args, 'events-per-user');
  const concurrency = intArg(args, 'concurrency', 25);
  const readers = intArg(args, 'readers', 2);
  const readDelayMs = intArg(args, 'read-delay-ms', 250);
  const timeoutMs = intArg(args, 'timeout-ms', 30_000);
  const staleSeen = intArg(args, 'stale-seen', 0);

  if (!baseUrl) throw new Error('--url is required');
  let target;
  try { target = new URL(baseUrl); } catch { throw new Error('--url must be a valid URL'); }
  if (target.protocol !== 'https:') throw new Error('--url must use https');
  const hostname = target.hostname.toLowerCase().replace(/\.$/, '');
  if (hostname === 'howmanyprompts.dev' || hostname.endsWith('.howmanyprompts.dev') || hostname === 'how-many-prompts.howmanyprompts.workers.dev') {
    throw new Error('REFUSED: production must never receive load-test traffic');
  }
  if (target.username || target.password || target.port || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('--url must be an HTTPS origin without credentials, port, path, query, or fragment');
  }
  if (hostname !== STAGING_HOST && (!args['allow-other-staging-host'] || !hostname.split('.').some(label => label.split('-').includes('staging')))) {
    throw new Error(`--url must be https://${STAGING_HOST}; use --allow-other-staging-host for a deliberate alternate staging target`);
  }
  if (!eventsPerUser) throw new Error('--events-per-user is required');
  if (!users || !projectsCount || !concurrency || !timeoutMs) throw new Error('--users, --projects, --concurrency, and --timeout-ms must be positive');
  if (readers > 20) throw new Error('--readers must stay at or below 20');
  if (readDelayMs < 50) throw new Error('--read-delay-ms must be at least 50');
  if (eventsPerUser > 2000) throw new Error('--events-per-user must stay at or below 2000 so contributor-cap 429s do not confound global-cap results');
  if (eventsPerUser % BATCH_SIZE !== 0) throw new Error('--events-per-user must be a multiple of 10 so expected batch outcomes are exact');

  const totalEvents = users * eventsPerUser;
  if (!Number.isSafeInteger(totalEvents)) throw new Error('total event count must be a safe integer');
  const seedWriteRows = projectsCount + users * 2 + staleSeen;
  if ((totalEvents >= 10_000 || seedWriteRows >= 1000) && !args['confirm-paid-load']) {
    throw new Error('refusing this write shape without --confirm-paid-load; run large tests only after Workers Paid is active');
  }
  if (totalEvents > GLOBAL_DAILY_EVENT_LIMIT && !args.reset) {
    throw new Error('cap-crossing runs require --reset so global-cap expectations are exact');
  }

  if (args['dry-run']) {
    console.log(JSON.stringify({
      dryRun: true, target: target.origin, users, projects: projectsCount, eventsPerUser,
      totalEvents, requests: totalEvents / BATCH_SIZE, concurrency, readers,
      expectedAcceptedEvents: Math.min(totalEvents, GLOBAL_DAILY_EVENT_LIMIT),
      expected200Batches: Math.min(totalEvents, GLOBAL_DAILY_EVENT_LIMIT) / BATCH_SIZE,
      expected429Batches: Math.max(0, totalEvents - GLOBAL_DAILY_EVENT_LIMIT) / BATCH_SIZE,
      note: 'Expected statuses assume an empty daily usage budget. No requests or D1 commands were sent.',
    }, null, 2));
    return;
  }

  const runTag = crypto.randomBytes(4).toString('hex');
  const staleTag = crypto.randomBytes(4).toString('hex');
  const owner = `hmp-load-${runTag}`;
  const now = Date.now();
  const projectBase = crypto.randomInt(900_000_000_000_000, 989_999_999_000_000);
  const projects = Array.from({ length: projectsCount }, (_, i) => {
    const name = `${owner}/repo-${i}`;
    return {
      id: `github:${projectBase + i}`,
      name,
      nameLc: `github:${name.toLowerCase()}`,
      path: `/github/${name}`,
    };
  });
  const userBase = crypto.randomInt(8_000_000_000, 9_000_000_000);
  const identities = Array.from({ length: users }, (_, i) => {
    const token = `hmp-load-${runTag}-${crypto.randomBytes(24).toString('hex')}`;
    return {
      token,
      hash: tokenCacheHash(token),
      user: `github:${userBase + i}`,
      project: projects[i % projects.length],
    };
  });

  const statements = [];
  if (args.reset) statements.push('DELETE FROM ingest_usage;');
  statements.push(...chunkRows(projects, 100, rows => `INSERT OR IGNORE INTO projects(id,name,name_lc,total,updated_at) VALUES ${rows.map(p => `(${sqlString(p.id)},${sqlString(p.name)},${sqlString(p.nameLc)},0,${now})`).join(',')}`));
  statements.push(...chunkRows(identities, 100, rows => `INSERT OR IGNORE INTO tokens(hash,user,valid,checked_at) VALUES ${rows.map(u => `(${sqlString(u.hash)},${sqlString(u.user)},1,${now})`).join(',')}`));
  statements.push(...chunkRows(identities, 100, rows => `INSERT OR IGNORE INTO access(user,project,ok,checked_at) VALUES ${rows.map(u => `(${sqlString(u.user)},${sqlString(u.project.id)},1,${now})`).join(',')}`));

  if (staleSeen) {
    const staleRows = Array.from({ length: staleSeen }, (_, i) => {
      const digest = crypto.createHash('sha256').update(`stale:${runTag}:${i}`).digest('hex');
      return { turnId: staleTag + digest.slice(8), createdAt: now - 91 * DAY_MS };
    });
    statements.push(...chunkRows(staleRows, 200, rows => `INSERT OR IGNORE INTO seen(turn_id,created_at) VALUES ${rows.map(r => `(${sqlString(r.turnId)},${r.createdAt})`).join(',')}`));
  }

  const sqlFile = path.join(os.tmpdir(), `hmp-staging-${runTag}.sql`);
  fs.writeFileSync(sqlFile, `${statements.join('\n')}\n`);
  try {
    console.error(`seeding ${users} users, ${projectsCount} projects, ${staleSeen} stale dedupe rows`);
    await executeSqlFile(sqlFile);
  } finally {
    fs.rmSync(sqlFile, { force: true });
  }

  if (args['seed-only']) {
    console.log(JSON.stringify({ runTag, staleTag, owner, seeded: { users, projects: projectsCount, staleSeen } }, null, 2));
    return;
  }

  console.error(`sending ${totalEvents} events in ${Math.ceil(totalEvents / BATCH_SIZE)} requests`);
  const statuses = {};
  const readStatuses = {};
  const latencies = [];
  const readLatencies = [];
  let counted = 0;
  let duplicate = 0;
  let denied = 0;
  let invalid = 0;
  let acceptedValid = 0;
  let networkErrors = 0;
  let jsonErrors = 0;
  let badRateLimits = 0;
  let stopReads = false;

  const readPaths = [
    '/',
    '/leaderboards/projects',
    '/leaderboards/agents',
    ...projects.slice(0, Math.min(projects.length, 10)).flatMap(p => [p.path, `${p.path}.svg`]),
  ];

  async function reader() {
    while (!stopReads) {
      const route = readPaths[crypto.randomInt(0, readPaths.length)];
      const started = performance.now();
      try {
        const res = await fetch(baseUrl + route, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        await res.arrayBuffer();
        addStatus(readStatuses, res.status);
        readLatencies.push(performance.now() - started);
      } catch {
        addStatus(readStatuses, 'network_error');
      }
      await sleep(readDelayMs);
    }
  }

  const batchesPerUser = eventsPerUser / BATCH_SIZE;
  const totalBatches = users * batchesPerUser;
  const startDay = new Date(now).toISOString().slice(0, 10);
  const beforeGlobalUsageRow = await queryOne(`SELECT COALESCE(n,0) AS n FROM ingest_usage WHERE user = '*' AND day = '${startDay}'`);
  const priorGlobalUsage = Number(beforeGlobalUsageRow.n ?? 0);
  const remainingGlobalCapacity = Math.max(0, GLOBAL_DAILY_EVENT_LIMIT - priorGlobalUsage);
  const expectedCounted = Math.min(totalEvents, Math.floor(remainingGlobalCapacity / BATCH_SIZE) * BATCH_SIZE);
  const expected200 = expectedCounted / BATCH_SIZE;
  const expected429 = totalBatches - expected200;
  let nextBatch = 0;

  function batchEvents(userIndex, batchIndex) {
    const first = batchIndex * BATCH_SIZE;
    const count = Math.min(BATCH_SIZE, eventsPerUser - first);
    const identity = identities[userIndex];
    const tsBase = now - crypto.randomInt(0, 60_000);
    return Array.from({ length: count }, (_, j) => {
      const eventIndex = first + j;
      const digest = crypto.createHash('sha256').update(`${runTag}:${userIndex}:${eventIndex}`).digest('hex');
      return {
        project: identity.project.id,
        agent: AGENTS[eventIndex % AGENTS.length],
        turn_id: runTag + digest.slice(8),
        ts: new Date(tsBase - eventIndex * 1000).toISOString(),
      };
    });
  }

  async function ingestWorker() {
    for (;;) {
      const batchNumber = nextBatch++;
      if (batchNumber >= totalBatches) return;
      const userIndex = batchNumber % users;
      const batchIndex = Math.floor(batchNumber / users);
      const identity = identities[userIndex];
      const events = batchEvents(userIndex, batchIndex);
      const started = performance.now();
      try {
        const res = await fetch(`${baseUrl}/api/events`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${identity.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ events }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        addStatus(statuses, res.status);
        latencies.push(performance.now() - started);
        let body = null;
        try { body = JSON.parse(text); } catch { jsonErrors++; }
        if (res.status === 429 && (body?.error !== 'rate_limited' || !(body.retry_after > 0) || !(Number(res.headers.get('Retry-After')) > 0))) badRateLimits++;
        if (res.status === 200 && body) {
          counted += body.counted ?? 0;
          duplicate += body.duplicate ?? 0;
          denied += body.denied ?? 0;
          invalid += body.invalid ?? 0;
          acceptedValid += (body.counted ?? 0) + (body.duplicate ?? 0) + (body.denied ?? 0);
        }
      } catch {
        networkErrors++;
        addStatus(statuses, 'network_error');
      }
    }
  }

  const readWorkers = Array.from({ length: readers }, () => reader());
  const ingestStarted = performance.now();
  await Promise.all(Array.from({ length: concurrency }, () => ingestWorker()));
  const ingestWallMs = performance.now() - ingestStarted;
  stopReads = true;
  await Promise.all(readWorkers);

  const endDay = new Date().toISOString().slice(0, 10);
  const [seenRow, projectRow, countRow, globalUsageRow] = await Promise.all([
    queryOne(`SELECT COUNT(*) AS n FROM seen WHERE turn_id LIKE '${runTag}%'`),
    queryOne(`SELECT COALESCE(SUM(total),0) AS n FROM projects WHERE name_lc LIKE 'github:${owner}/%'`),
    queryOne(`SELECT COALESCE(SUM(n),0) AS n FROM counts WHERE CAST(substr(project, 8) AS INTEGER) BETWEEN ${projectBase} AND ${projectBase + projectsCount - 1}`),
    queryOne(`SELECT COALESCE(n,0) AS n FROM ingest_usage WHERE user = '*' AND day = '${startDay}'`),
  ]);

  const dbSeen = Number(seenRow.n ?? 0);
  const dbProjectTotal = Number(projectRow.n ?? 0);
  const dbCounts = Number(countRow.n ?? 0);
  const globalUsage = Number(globalUsageRow.n ?? 0);
  const failures = [];
  if (networkErrors) failures.push(`${networkErrors} ingest network/timeout errors`);
  if (jsonErrors) failures.push(`${jsonErrors} non-JSON ingest responses`);
  if (badRateLimits) failures.push(`${badRateLimits} 429 responses did not match the application's rate-limit response`);
  if (denied) failures.push(`${denied} events denied despite seeded access`);
  if (invalid) failures.push(`${invalid} events invalid`);
  if (duplicate) failures.push(`${duplicate} unexpected duplicates`);
  if (endDay !== startDay) failures.push('run crossed UTC midnight, so daily-cap verification is invalid');
  for (const [status, n] of Object.entries(statuses)) {
    if (status !== '200' && status !== '429') failures.push(`${n} unexpected ingest responses with status ${status}`);
  }
  for (const [status, n] of Object.entries(readStatuses)) {
    if (status !== '200' && status !== '404') failures.push(`${n} unexpected read responses with status ${status}`);
  }
  if (countStatus(statuses, 200) !== expected200) failures.push(`200 batch count (${countStatus(statuses, 200)}) does not match expected count (${expected200})`);
  if (countStatus(statuses, 429) !== expected429) failures.push(`429 batch count (${countStatus(statuses, 429)}) does not match expected count (${expected429})`);
  if (acceptedValid !== expectedCounted) failures.push(`accepted valid events (${acceptedValid}) do not match expected count (${expectedCounted})`);
  if (counted !== expectedCounted) failures.push(`counted events (${counted}) do not match expected count (${expectedCounted})`);
  if (globalUsage !== priorGlobalUsage + expectedCounted) failures.push(`global usage (${globalUsage}) does not match prior usage plus expected events (${priorGlobalUsage + expectedCounted})`);
  if (dbSeen !== counted) failures.push(`dedupe rows for new events (${dbSeen}) do not match counted events (${counted})`);
  if (dbProjectTotal !== counted) failures.push(`project totals (${dbProjectTotal}) do not match counted events (${counted})`);
  if (dbCounts !== counted) failures.push(`count rows (${dbCounts}) do not match counted events (${counted})`);

  const summary = {
    runTag,
    staleTag,
    owner,
    totalEvents,
    totalBatches,
    seed: { users, projects: projectsCount, staleSeen, reset: Boolean(args.reset) },
    ingest: {
      requests: totalBatches,
      accepted: countStatus(statuses, 200),
      rateLimited: countStatus(statuses, 429),
      otherErrors: totalBatches - countStatus(statuses, 200) - countStatus(statuses, 429),
      jsonErrors,
      badRateLimits,
      statuses,
      counted,
      duplicate,
      denied,
      invalid,
      acceptedValid,
      networkErrors,
      wallMs: Math.round(ingestWallMs),
      attemptedEventsPerSecond: Math.round((totalEvents / (ingestWallMs / 1000)) * 10) / 10,
      acceptedEventsPerSecond: Math.round((counted / (ingestWallMs / 1000)) * 10) / 10,
      serverErrorResponses: Object.entries(statuses).reduce((sum, [status, n]) => sum + (Number(status) >= 500 ? n : 0), 0),
      latencyMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        p99: percentile(latencies, 99),
      },
    },
    reads: {
      statuses: readStatuses,
      requests: readLatencies.length + (readStatuses.network_error ?? 0),
      errors: Object.entries(readStatuses).reduce((sum, [status, n]) => sum + (status === '200' || status === '404' ? 0 : n), 0),
      latencyMs: {
        p50: percentile(readLatencies, 50),
        p95: percentile(readLatencies, 95),
        p99: percentile(readLatencies, 99),
      },
    },
    database: {
      newDedupeRows: dbSeen,
      projectTotal: dbProjectTotal,
      globalUsage,
      countRows: dbCounts,
      minimumRowWrites: counted * 4,
      note: 'minimumRowWrites counts one count update, agent-rollup update, project-total update, and dedupe insert per counted event; D1 index writes and auth/rate-limit rows are additional',
    },
    measurementGaps: [
      'Use Workers observability for server-side CPU time; this harness measures client-observed wall latency',
      staleSeen ? 'Expired synthetic dedupe rows were seeded under staleTag; verify hourly cron pruning after the next scheduled run' : 'Pass --stale-seen to seed expired dedupe rows for pruning verification',
    ],
    failures,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (failures.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    usage();
    process.exit(1);
  });
}
