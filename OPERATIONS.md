# Operations

Cost and limit notes as of 2026-12-05. Recheck the Cloudflare and GitHub pricing pages before launch because these limits change.

## Fixed costs

- Domain: normally about $10 to $15 per year for a `.dev`, depending on the registrar.
- Workers Paid: $5 per month minimum. Treat this as the production baseline.
- Production Workers spend controls: email warning at $10 of variable Workers spend and hard usage block at $25. These cover Workers only, not D1. A separate account-wide budget alert emails at $25 of usage-based spend across all products, including D1. A usage block takes the service down until the limit is raised or the billing period ends; that is the deliberate cost-versus-availability tradeoff.
- npm and a public GitHub repository: no charge.
- GitHub API: no direct charge, but rate limits apply.

Workers Free can run a small trial. Its daily limits make a public launch fragile: 100,000 Worker requests per day, 5 million D1 rows read per day, 100,000 D1 rows written per day, and a 500 MB per-database limit. As of 2026-12-05 production is still on Workers Free; upgrade before launch. The desired 100 ms Worker CPU limit is intentionally not deployed yet because Cloudflare rejects custom CPU limits on the Free plan.

## Cloudflare usage costs

Workers Paid includes 10 million requests and 30 million CPU-ms per month. Extra requests cost $0.30 per million; extra CPU time costs $0.02 per million CPU-ms. This service is cheap per request because badges usually come from the edge cache and ingest requests are small.

D1 Paid includes 25 billion rows read, 50 million rows written, and 5 GB stored per month. Extra usage is $0.001 per million rows read, $1 per million rows written, and $0.75 per GB-month. A paid database can grow to 10 GB.

Use 6 to 8 billed D1 write rows per newly counted prompt as the launch planning range. This covers the count update, project total update, dedupe row and index, later dedupe deletion and index, plus amortized auth/access/rate-limit writes. D1 bills index writes too. At one million counted prompts per month, plan for roughly 7 million written rows per month, still inside the paid allowance. The same volume averages about 233,000 written rows per day, above the free-plan daily cap.

Page and badge traffic usually decides Worker request volume; prompt count decides database writes. Example: 20 million total HTTP requests in a month costs the $5 base plus about $3 for the 10 million requests above the paid allowance, before any D1 overage.

Workers observability is enabled with invocation logs disabled and traces sampled at 1%. Current observability pricing includes 50 GB ingestion and 10 GB-month storage on paid plans, then $0.25 per GB ingested and $0.10 per GB-month stored. The free allowance is 0.5 GB ingested per day.

## GitHub rate limits

- User token identity and push-access checks count against that user's 5,000 requests per hour. The server caches valid results for 24 hours and invalid bearer-token results for 30 minutes.
- Badge lookups for repos not yet tracked use `api.github.com/repos/OWNER/REPO`. Without a server token these are unauthenticated and limited to 60 requests per hour per source IP.
- Set a `GITHUB_TOKEN` Worker secret for production. Use a dedicated fine-grained GitHub token limited to public repository read access. Do not reuse a broad personal token.

```bash
cd server
npx wrangler secret put GITHUB_TOKEN
```

## Cache policy

| Response | Browser TTL | Worker edge-cache TTL |
|---|---:|---:|
| badge SVG | 60 seconds | 60 seconds |
| tracked project page | 5 seconds | 5 seconds |
| home page | 5 minutes | 5 minutes |
| leaderboard | 2 minutes | 2 minutes |
| privacy page | 1 hour | 1 hour |

Untracked project pages use `no-store`. Cache keys ignore junk query parameters. Theme-aware HTML keys include the theme state and send `Vary: Cookie`.

Cloudflare's default zone Browser Cache TTL is four hours. It can rewrite `max-age` inside responses stored in the Cache API, which caused production badge hits to return `max-age=14400` even though misses returned `max-age=60`. The Worker resets `Cache-Control` on every cache hit before returning it. Keep that behavior unless the zone is changed to Respect Existing Headers and production headers prove it. GitHub Camo is outside hmp's control and can add another cache layer.

## Abuse controls already in code

- POST bodies over 100 KB are rejected.
- One upload can contain at most 200 events and 5 projects. The official CLI sends at most 10 events per request so normal uploads fit the Workers Free D1 statement limit.
- A contributor can submit at most 2,000 valid event attempts per UTC day. The service also accepts at most 250,000 valid event attempts globally per UTC day. Events over either cap receive 429 and remain in the local queue for a later retry.
- Badge, project-page, and leaderboard cache keys ignore junk query parameters, so `?nocache=` or cache-busting junk cannot multiply origin work.
- GitHub repository-ID lookups are edge-cached for 1 hour when found and 5 minutes when missing. Tracked project pages are edge-cached for 5 seconds; untracked project pages remain uncached so a new install can appear immediately.
- Push-access and valid identity checks are cached for 24 hours and then revalidated. GitHub 401 identity failures are treated as invalid bearer tokens and cached for 30 minutes. GitHub 403 identity failures are treated as temporary host errors because they can mean rate limiting or lockout; the local CLI queue retains events during that delay.
- Tokens are never stored raw. Only SHA-256 token hashes are stored. Valid identity rows stop being used after 24 hours. Invalid-token rows stop being used after 30 minutes. Hourly cleanup removes expired rows.
- Dedupe hashes are pruned after 90 days. Rate-limit rows are pruned after their UTC day. Large dedupe pruning runs in bounded batches so one cron invocation does not attempt an unbounded delete.

The 250,000/day global cap is the cost circuit breaker. Sustained at that level, ingest is about 7.5 million events per month before batching, roughly 52.5 million planned D1 write rows per month, and about 5.5 GB of 90-day dedupe rows. That is intentionally near the paid included allowances and far below the 10 GB hard database cap.

Counts are still self-reported. Push access stops random outsiders, but a maintainer can fabricate valid-looking events. Treat counts and leaderboards as approximate signals, not proof of work.

## Fabricated-count policy

Launch policy: accept and label. hmp cannot prove that a reported prompt happened. Push access only proves that the sender could write to the repository when checked. Leaderboards already say that counts are not independently verified.

The contributor and global daily caps bound fabrication. If a project clearly games the board, do not edit count rows. Record the evidence in an operations note, then decide publicly whether to hide that project from leaderboards. Hiding requires a moderation flag and deploy, so it is not part of the launch path.

Prepared answer: "Counts are self-reported by people with push access. hmp measures reported agent use. We cap daily ingest and may hide clear abuse from public boards."

## Required Cloudflare rules

The production Free zone has one combined rate-limiting rule, because Free zones include only one rate-limiting rule:

- Expression: `(http.request.uri.path eq "/api/events") or (starts_with(http.request.uri.path, "/github/")) or (starts_with(http.request.uri.path, "/leaderboards"))`
- Characteristics: `cf.colo.id` plus IP (`cf.colo.id` is mandatory in the API)
- Threshold: 50 requests per 10 seconds
- Action: Block for 10 seconds

The production edge is also configured to redirect HTTP to HTTPS, require TLS 1.2 or newer, use Full (strict), and send HSTS. Keep those settings enabled.

Invalid bearer tokens are cached for 30 minutes, which reduces repeated bad-token fanout to GitHub. The ingest half of this rule still blocks bursts before the Worker runs. The badge half limits unknown-repository lookup bursts. Backfills can hit the ingest rule and will retry later without losing events.

If the zone is upgraded to a plan with multiple rules, split this into separate ingest and badge rules. A better badge rule would allow about 100 requests per minute per IP with a longer mitigation timeout.

## Staging burst load test

`server/wrangler.staging.toml` deploys `how-many-prompts-staging` to workers.dev and uses the separate `hmp-staging` D1 database. `scripts/load-test-staging.mjs` seeds synthetic projects, users, identity rows, and access rows. The bearer tokens are random test values pre-cached in D1, so the test exercises hmp and D1 without calling GitHub.

First setup, or redeploy after server changes:

```bash
cd server
npx wrangler deploy -c wrangler.staging.toml
npx wrangler d1 migrations apply hmp-staging --remote --force -c wrangler.staging.toml
```

Small smoke test:

```bash
node scripts/load-test-staging.mjs \
  --url https://how-many-prompts-staging.howmanyprompts.workers.dev \
  --users 5 --events-per-user 20 --concurrency 2 --readers 1
```

The first smoke run passed with 100 counted events, 10 of 10 ingest requests returning 200, matching dedupe rows and project totals, and no harness failures. Initial project reads can return 404 until the first counted event makes a synthetic project tracked.

Full cap-crossing run after Workers Paid is active:

```bash
node scripts/load-test-staging.mjs \
  --url https://how-many-prompts-staging.howmanyprompts.workers.dev \
  --users 150 --events-per-user 1800 --concurrency 40 --readers 4 \
  --reset --stale-seen 10000 --confirm-paid-load
```

That shape sends 270,000 valid event attempts in batches of 10. It should accept about 250,000 events and return 429 for the remainder. Do not run it on Workers Free: D1 write limits make the result unrepresentative and can consume the daily free allowance. `--reset` deletes only staging `ingest_usage` rows; the script is hard-coded to `hmp-staging` through `wrangler.staging.toml`.

The output must show matching counted events, new dedupe rows, and project totals. It reports client-observed wall latency, status mix, throughput, and a lower bound for D1 row writes. Use Workers observability during the run for server-side CPU time and trace-level D1 errors. The harness does not retry 429 responses; queue retention for 429 is covered by CLI tests.

To verify pruning after the next hourly cron, replace `<runTag>` with the printed value. This count should become zero:

```sql
SELECT COUNT(*) AS n
FROM seen
WHERE turn_id LIKE '<runTag>%'
  AND created_at < CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 7776000000;
```

## Scaling watchpoints

- D1 database size. The hard paid limit is 10 GB.
- D1 rows written per day on the free plan.
- Worker request count, error rate, and CPU time.
- GitHub 403 responses from repository lookup or access checks.
- Leaderboard query latency as `counts` grows. The current hot queries are indexed, but very large tables may need rollup rows later.
- Project leaderboard HTML size and query time. Search evaluates all matching projects so results are not limited to the first 100; if growth makes this expensive, add pagination or a bounded ranked page as a product decision.
- Access-cache staleness. Permission or repository visibility changes can take up to 24 hours to affect counting.
