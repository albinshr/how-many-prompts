# how-many-prompts architecture

Status: mixed. The schema, global ingest ceiling, read caching, and invalid-token negative caching are implemented. Aggregate write batching, 30-day dedupe retention, and client-side sync coalescing remain proposals.

Date: 2026-12-05

## Goal

Run the first public version with the fewest moving parts that can survive a 1,000-user launch:

- one Cloudflare Worker
- one D1 database
- one npm CLI
- GitHub as the identity and repository authority
- no queue service, no Durable Objects, no KV namespace, no R2 bucket, no analytics pipeline

The design below keeps the service useful while bounding three scarce resources: Worker requests, D1 writes, and D1 storage.

## System layout

```text
coding agent
   |
   | hook payload on the user's machine
   v
hmp track ------------------ prompt text stays local
   |
   | one JSONL queue entry: agent, repo cwd, time, turn hash
   v
hmp sync
   |  batches queued events, resolves public GitHub repo id
   |  HTTPS POST /api/events with a scopeless GitHub token
   v
Cloudflare edge
   |  WAF rate limit before the Worker runs
   v
Worker: how-many-prompts
   |-- GET badge SVGs, project pages, home, leaderboards
   |-- POST /api/events
   |-- hourly retention cron
   |
   | D1 binding
   v
D1 database: hmp
   |
   | cache misses and permission checks only
   v
GitHub REST API
```

npm distributes the CLI. GitHub hosts the source and README badges. Cloudflare serves every application response. There is no separate application server.

## Resource budget

The launch design uses a global ingest ceiling of 250,000 valid event attempts per UTC day. Per contributor, the limit is 2,000 per UTC day.

At the global ceiling for a full month:

| Resource | Approximate volume | Target result |
|---|---:|---|
| Counted events | 7.5m/month | product-level upper bound |
| Ingest POSTs, usually batched 10 at a time | 750k/month | far below Worker allowance |
| D1 writes after batch aggregation | roughly 15m-30m rows/month | below the 50m rows included with Workers Paid |
| Dedupe rows after 30 days | 7.5m rows | about 1.8 GB including the measured index overhead |
| D1 storage target | under 5 GB | inside the paid included storage |
| D1 hard cap | 10 GB | should not be approached |

The 1.8 GB estimate uses the measured 244 bytes per `seen` row, including its retention index. The write range is an estimate because D1 also bills index writes. Load testing must replace the estimate with measured production behavior.

Public badge and page traffic is independent of prompt volume. Worker pricing is the main cost there: 10m requests included each month on Workers Paid, then $0.30 per million. CPU is small because measured production CPU is about 1.17 ms per request.

## Data minimization

Only four event fields cross the network:

```json
{
  "project": "github:123456789",
  "agent": "claude-code",
  "turn_id": "64 lowercase hex characters",
  "ts": "RFC 3339 timestamp"
}
```

The server never receives prompt text. It receives the bearer token needed to verify identity and push access, uses it in memory, and stores only its SHA-256 hash.

### Current target schema

```sql
projects(
  id TEXT PRIMARY KEY,
  name TEXT,
  name_lc TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)

counts(
  project TEXT NOT NULL,
  day TEXT NOT NULL,
  agent TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (project, day, agent)
)

seen(
  turn_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
) WITHOUT ROWID

tokens(
  hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  valid INTEGER NOT NULL DEFAULT 1,
  checked_at INTEGER NOT NULL
)

access(
  user TEXT NOT NULL,
  project TEXT NOT NULL,
  ok INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (user, project)
)

ingest_usage(
  user TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (user, day)
)
```

Migration `0006_remove_user_attribution` removes user attribution from count rows and drops the unused `users` table. Migration `0007_remove_project_owner` removes `projects.owner_user`. Applying them cannot be undone.

## Write path

### Current shape

Each accepted event currently causes three logical writes:

1. increment the project/day/agent count
2. increment the project total
3. insert the dedupe hash

That is correct but wasteful for backfills. Ten events in the same project and day can cause twenty repeated counter writes plus ten dedupe inserts.

### Proposed shape

Use the fact that D1 runs one `batch()` in one SQLite transaction. For each upload:

1. Remove duplicate turn ids inside the request in JavaScript, keeping the first event.
2. Group events by `(project, day, agent)`.
3. Before inserting any `seen` rows, upsert each aggregate group once. The SQL counts only turn ids absent from `seen` through a `VALUES` list.
4. Update each project total once per project with the number of new events in that project.
5. Insert all dedupe hashes in one multi-row `INSERT OR IGNORE`.
6. Read the insert result count and return it as `counted`.

For a normal ten-event batch in one project, day, and agent, the lower bound becomes:

- one count-row write
- one project-total write
- ten dedupe-row writes

This is close to the minimum possible design while keeping exact counts. Every distinct event needs one dedupe row. Aggregate rows only need writing once per affected group.

Required tests:

- repeated posts do not count twice
- duplicate turn ids inside one batch count once
- events spanning midnight aggregate into the correct days
- a failed batch rolls back counts, totals, and dedupe rows together
- concurrent duplicate uploads do not double count

## Retention

| Data | Current retention | Proposed retention | Reason |
|---|---:|---:|---|
| `seen` dedupe hashes | 90 days | 30 days | cuts the dominant storage cost by about three times |
| valid token identity cache | 24 hours | 24 hours | balances GitHub calls with permission freshness |
| invalid bearer-token cache | 30 minutes | 30 minutes | prevents bad-token fanout to GitHub |
| push-access cache | 24 hours | 24 hours | same tradeoff |
| daily ingest usage | current UTC day | current UTC day | needed only for rate limits |
| raw count rows | indefinite | indefinite for launch | needed for project breakdowns and time-window boards |

Thirty days of dedupe retention still covers offline laptops, retries, and ordinary backfills. A client offline for more than thirty days can upload an old duplicate after the hash expires. Counts are already approximate and self-reported, so the storage saving is worth that rare error.

Retention pruning stays bounded: at most 1,000 dedupe rows per delete batch and 100 batches per hour. At the global ceiling, that capacity is several times the daily expiration volume.

## Read path and caching

| Route or lookup | Current cache behavior | Reason |
|---|---|---|
| badge SVG | 60 seconds | badges do not need second-level freshness |
| home page | 5 minutes | the install-page count can lag slightly |
| leaderboards | 2 minutes | public rankings can lag slightly |
| project page | 5 seconds | collapses viral click bursts while looking live to a human |
| unknown repository lookup | 5 minutes | prevents repeated GitHub lookups |
| found repository lookup | 1 hour | repo ids are stable and survive renames |
| identity and push access | 24 hours | already implemented |
| invalid bearer token | 30 minutes | prevents bad-token fanout to GitHub |

Cache keys must keep only known query parameters. Junk parameters such as `?nocache=` must not create new cache keys.

Tracked project pages can be up to five seconds old. Untracked project pages remain uncached so a first successful install can appear immediately. Cache-hit responses reset `Cache-Control` before returning because Cloudflare's zone Browser Cache TTL can rewrite responses stored in the Cache API to its default four-hour browser lifetime.

## CLI upload behavior

The local queue remains the reliability boundary. Hooks must stay non-blocking and must never lose events because the network or server is down.

Current upload policy:

- write the event locally before doing anything else
- upload when ten events are waiting
- retry later after network errors, 429, 5xx, or missing project remote
- drop only malformed events after a definitive server 400

The proposed addition is to coalesce rapid prompts for a few seconds before upload. A short client-side delay is invisible because badge freshness is already about a minute. Coalescing reduces Worker requests and gives the server batches that can use aggregate writes.

## Abuse and cost controls in order

1. Cloudflare WAF rate limit blocks bursts before the Worker runs.
2. Body and schema validation cap work per request: 100 KB, 200 events, 5 projects.
3. Identity and permission checks use cached data before calling GitHub.
4. Contributor cap allows at most 2,000 valid attempts per UTC day.
5. Global cap allows at most 250,000 valid attempts per UTC day.
6. Aggregated writes reduce the D1 cost of valid traffic.
7. Retention prevents storage from growing without bound.
8. Workers alerts email at $10 of variable Workers usage and hard-block Workers at $25.
9. An account-wide budget alert emails at $25 of usage-based spend across products, including D1.

The Workers controls are configured but inactive until the account has a Workers Paid billing period. D1 has no hard usage-block control, so database monitoring remains necessary.

## What is intentionally absent

| Service or feature | Reason it is absent |
|---|---|
| Durable Objects | exact counters do not need per-object coordination; D1 transactions are enough |
| Queues | the CLI already queues locally, and ingest volume does not need another pipeline |
| KV | eventually consistent storage is a poor fit for counters and permissions |
| R2 | no large objects or files exist |
| Analytics engine | good for telemetry, but cannot enforce relational dedupe and caps |
| a web framework | server-rendered strings keep the Worker small and CPU low |
| user accounts on the server | GitHub identity is enough for version 1 |

Adding any of these should require a measured need, not anticipation.

## Scaling sequence

1. Keep the 250,000/day global cap for launch.
2. Measure real read/write amplification and D1 latency under the staging load test.
3. Add D1 storage and write-volume monitoring before raising the cap.
4. Add rollup rows when leaderboard scans show measurable latency.
5. Consider binary dedupe hashes only if storage becomes a measured problem.
6. Consider sharding or a different dedupe store only if the product outgrows one 10 GB D1 database.

Binary hashes would save storage, but they add migration and binding complexity. The 30-day retention change should make them unnecessary for the first scale target.

## Migration plan after approval

### Phase 1: manual launch blockers

- upgrade the account to Workers Paid
- deploy the 100 ms CPU limit after verifying large batches
- create the GitHub OAuth app and set the CLI client id
- set the dedicated read-only `GITHUB_TOKEN` Worker secret
- publish the npm package before posting publicly

### Phase 2: resource-minimizing backend

- implement aggregate write batches
- change dedupe retention from 90 to 30 days

### Phase 3: client efficiency

- coalesce rapid syncs
- verify no event loss across queue rotation, offline periods, 429 responses, and process shutdown

### Phase 4: proof

- run `scripts/load-test-staging.mjs` against the staging Worker across the global cap
- measure D1 rows read and written, Worker CPU, errors, and latency
- set D1 size and write-volume alerts
- update `OPERATIONS.md` with measured numbers

## Approval decisions

Please approve or reject each item before implementation:

1. Reduce dedupe retention from 90 days to 30 days.
2. Implement exact aggregate write batching.
3. Coalesce rapid CLI syncs for a few seconds.

User-attribution removal, project-owner removal, read caching, and invalid-token negative caching are implemented. Aggregate batching, shorter dedupe retention, and client coalescing remain open decisions. Together they would reduce cost and stored data without adding another service.
