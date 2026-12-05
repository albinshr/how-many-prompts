# Operations

Cost and limit notes as of 2026-12-05. Recheck the Cloudflare and GitHub pricing pages before launch because these limits change.

## Fixed costs

- Domain: normally about $10 to $15 per year for a `.dev`, depending on the registrar.
- Workers Paid: $5 per month minimum. Treat this as the production baseline.
- npm and a public GitHub repository: no charge.
- GitHub API: no direct charge, but rate limits apply.

Workers Free can run a small trial. Its daily limits make a public launch fragile: 100,000 Worker requests per day, 5 million D1 rows read per day, 100,000 D1 rows written per day, and a 500 MB per-database limit.

## Cloudflare usage costs

Workers Paid includes 10 million requests and 30 million CPU-ms per month. Extra requests cost $0.30 per million; extra CPU time costs $0.02 per million CPU-ms. This service is cheap per request because badges usually come from the edge cache and ingest requests are small.

D1 Paid includes 25 billion rows read, 50 million rows written, and 5 GB stored per month. Extra usage is $0.001 per million rows read, $1 per million rows written, and $0.75 per GB-month. A paid database can grow to 10 GB.

A newly counted prompt writes about 4 rows over its lifetime: count, project total, dedupe hash, and later dedupe deletion. Auth cache, rate-limit, and batch rows add a small amount. At one million counted prompts per month, write volume is roughly 4 million rows per month, still inside the paid allowance. The same volume averages about 133,000 written rows per day, above the free-plan daily cap.

Page and badge traffic usually decides Worker request volume; prompt count decides database writes. Example: 20 million total HTTP requests in a month costs the $5 base plus about $3 for the 10 million requests above the paid allowance, before any D1 overage.

Workers observability is enabled with invocation logs disabled and traces sampled at 1%. Current observability pricing includes 50 GB ingestion and 10 GB-month storage on paid plans, then $0.25 per GB ingested and $0.10 per GB-month stored. The free allowance is 0.5 GB ingested per day.

## GitHub rate limits

- User token identity and push-access checks count against that user's 5,000 requests per hour. The server caches both results for 24 hours.
- Badge lookups for repos not yet tracked use `api.github.com/repos/OWNER/REPO`. Without a server token these are unauthenticated and limited to 60 requests per hour per source IP.
- Set a `GITHUB_TOKEN` Worker secret for production. Use a dedicated fine-grained GitHub token limited to public repository read access. Do not reuse a broad personal token.

```bash
cd server
npx wrangler secret put GITHUB_TOKEN
```

## Abuse controls already in code

- POST bodies over 100 KB are rejected.
- One upload can contain at most 200 events and 5 projects. The official CLI sends at most 10 events per request so normal uploads fit the Workers Free D1 statement limit.
- A contributor can submit at most 2,000 valid event attempts per UTC day. Events over the cap receive 429 and remain in the local queue for a later retry.
- Badge and leaderboard cache keys ignore junk query parameters, so `?nocache=` or cache-busting junk cannot multiply origin work.
- GitHub repository-ID lookups are edge-cached for 1 hour when found and 5 minutes when missing. Project pages themselves remain uncached.
- Push-access and identity checks are cached for 24 hours and then revalidated.
- Tokens are never stored raw. Only SHA-256 token hashes are stored, and those rows are pruned after 24 hours.
- Dedupe hashes are pruned after 90 days. Rate-limit rows are pruned after their UTC day.

Counts are still self-reported. Push access stops random outsiders, but a maintainer can fabricate valid-looking events. Treat counts and leaderboards as approximate signals, not proof of work.

## Recommended Cloudflare rule

Add one WAF rate-limiting rule for ingest:

- Expression: `(http.request.uri.path eq "/api/events" and http.request.method eq "POST")`
- Characteristic: IP
- Threshold: 50 requests per 10 seconds
- Action: Block for 10 seconds

This is a starting point. Backfills can hit it and will retry later without losing events. Tune it after real traffic exists.

## Scaling watchpoints

- D1 database size. The hard paid limit is 10 GB.
- D1 rows written per day on the free plan.
- Worker request count, error rate, and CPU time.
- GitHub 403 responses from repository lookup or access checks.
- Leaderboard query latency as `counts` grows. The current hot queries are indexed, but very large tables may need rollup rows later.
- Access-cache staleness. Permission or repository visibility changes can take up to 24 hours to affect counting.
