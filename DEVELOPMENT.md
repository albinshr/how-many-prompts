# Development

Use a maintained Node release, at least 24.22.2, built with OpenSSL 3.5 or newer, and git. The published CLI checks this baseline before running. Unsupported runtimes skip tracking hooks silently so they never block the coding agent. The local server runs on wrangler, which `npm install` installs.

```bash
npm install
npm test
```

`npm test` runs three suites: the badge renderer against the reference SVGs in `design/badge/svg/`, the server on a local D1 database with GitHub mocked, and the CLI. The CLI tests use temp folders and throwaway keychain entries, so they don't touch your agent configs or your real login.

## Check transport and dependency trust

Run `npm audit signatures` to verify available registry signatures and attestations for installed dependencies. CI and `npm run release:check` run this alongside the vulnerability audit. Do not bypass verification failures. Registry signatures and provenance are not post-quantum signatures; a future ML-DSA release policy also needs an independently trusted verifier and protected signing keys.

Run `npm run check:transport` for credential-free TLS 1.3 handshakes to the public HMP, GitHub, GitHub API, and npm registry endpoints. Output contains runtime versions, endpoint names, negotiated protocol, key-exchange group, cipher, and authentication status. It never sends HTTP requests, reads tokens, or logs session secrets.

`npm run check:transport -- --require-hybrid` offers only `X25519MLKEM768` and exits nonzero if any endpoint cannot negotiate it. The default check reports classical or unknown groups without failing unless a handshake errors. These checks do not change CLI transport policy, measure Worker egress, or establish post-quantum certificate authentication. GitHub endpoints may still require classical key exchange; do not enforce hybrid-only egress without testing compatibility. Public endpoint checks are manual, not part of offline unit tests.

## Run the server locally

```bash
cd server
npx wrangler d1 migrations apply hmp --local
npx wrangler dev
```

Optional: copy `.dev.vars.example` to `.dev.vars` and set `GITHUB_TOKEN` to raise the GitHub API rate limit for repo lookups. `.dev.vars` is gitignored; never commit real tokens.

The server listens on http://localhost:8787. Try these pages:

- `/github/OWNER/REPO.svg` for the badge (`?style=flat-square` or `?style=for-the-badge` for the other styles)
- `/github/OWNER/REPO` for the project page
- `/leaderboards/projects` and `/leaderboards/agents` for the leaderboards (`?window=today`, `?window=week`, `?window=month` or `?window=all`; projects also accepts `?q=text`)
- `/github/torvalds/linux.svg` for the "not tracked" badge

## Try the CLI against the local server

These commands use a scratch data folder so your real `~/.how-many-prompts` stays empty. They do add our hook to the agent configs on your machine. Run the uninstall at the end to put them back exactly as they were.

1. Sign in. Until a real OAuth client ID is built in, local development can explicitly use the broader GitHub CLI token:

   ```bash
   export HMP_HOME=/tmp/hmp-dev HMP_SERVER=http://localhost:8787 HMP_KEYCHAIN_SERVICE=hmp-dev HMP_ALLOW_GH_CLI_TOKEN=1
   node /path/to/how-many-prompts/cli/bin/hmp.mjs login
   ```

   Do not use this fallback in the published CLI. It grants broader access than the no-scope device-flow token.

2. Install the hooks and point them at the local server. Run this inside a GitHub repo you can push to:

   ```bash
   export HMP_HOME=/tmp/hmp-dev HMP_SERVER=http://localhost:8787 HMP_KEYCHAIN_SERVICE=hmp-dev
   node /path/to/how-many-prompts/cli/bin/hmp.mjs
   ```

   It prints which agents got a hook and the badge snippet for the repo.

3. Send one prompt from Claude Code, Codex, Cursor, Devin or Gemini CLI in that repo. Then check the result:

   ```bash
   node /path/to/how-many-prompts/cli/bin/hmp.mjs status
   curl -s "http://localhost:8787/github/OWNER/REPO.svg"
   ```

   The badge allows 60 seconds of caching. If it was requested before the prompt, wait a minute and retry.

4. Private and non-GitHub repos: `status` explains that they are not counted, and sync drops their queued events without uploading them.

5. Clean up:

   ```bash
   node /path/to/how-many-prompts/cli/bin/hmp.mjs uninstall
   security delete-generic-password -s hmp-dev -a github
   rm -rf /tmp/hmp-dev
   ```

   Keep `HMP_HOME` set when you run the uninstall. It reads its backups from that folder. The `security` command removes the token on macOS.

## Deploy the server

1. Register `howmanyprompts.dev` and add it as an active zone in your Cloudflare account. If another registrar holds it, point the domain at the Cloudflare nameservers.
2. Ensure the Cloudflare account has a `workers.dev` subdomain. Cron trigger creation fails without one, even when the Worker uses only a custom domain.
3. Log in and deploy. Wrangler automatically creates the `hmp` D1 database because `wrangler.toml` has no `database_id`:

   ```bash
   cd server
   npx wrangler login
   npx wrangler deploy
   ```

   The `custom_domain` route in `wrangler.toml` makes Cloudflare create the DNS record and certificate for `howmanyprompts.dev`.

4. Apply migrations:

   ```bash
   npx wrangler d1 migrations apply hmp --remote
   ```

5. Add a dedicated public-read GitHub token as the `GITHUB_TOKEN` secret, then configure the required WAF rate-limiting rules. Exact limits and cost notes are in `OPERATIONS.md`.

   ```bash
   npx wrangler secret put GITHUB_TOKEN
   ```

6. Verify the badge:

   ```bash
   curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg
   ```

   It should print `200 image/svg+xml; charset=utf-8`. If `README.md` still has the local placeholder badge, restore the dynamic badge:

   ```md
   [![prompts](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg)](https://howmanyprompts.dev/github/albinshr/how-many-prompts)
   ```

## Load-test staging

Use `scripts/load-test-staging.mjs` only against staging, never production. It uses Node built-ins and `fetch` for traffic, plus the installed Wrangler CLI to seed and verify the separate `hmp-staging` D1 database. Deploy `server/wrangler.staging.toml` and apply its migrations first. Large runs require Workers Paid and consume the staging daily ingest budget.

Preview a 1,000-install backfill without network requests or database changes:

```bash
node scripts/load-test-staging.mjs \
  --url https://how-many-prompts-staging.howmanyprompts.workers.dev \
  --users 1000 --events-per-user 270 --concurrency 40 --readers 4 \
  --reset --confirm-paid-load --dry-run
```

Remove `--dry-run` only when ready to send traffic. `--reset` deletes staging daily ingest usage; do not share staging with other ingest traffic during the run. Synthetic users, projects, token hashes, and access rows are seeded before traffic so no real GitHub tokens or GitHub API calls are needed. Seeded identity and access caches expire after 24 hours. Synthetic count and dedupe rows remain in staging afterward.

This shape sends 27,000 ten-event POSTs, including 2,000 expected 429s after the 250,000-event global cap. It continues after 429 rather than retrying. Each synthetic install stays below the 2,000-event contributor cap. Concurrent readers request badges, project pages, and leaderboards. JSON output reports request statuses, accepted events, errors, wall time, and p50/p95/p99 read and ingest latencies. Initial synthetic project reads can return 404 before their first events are counted; these appear in read errors but do not fail verification. Unexpected ingest statuses, malformed 429s, count mismatches, and crossing UTC midnight fail verification.

`--help` lists all options. URLs are required, production hosts are refused, and redirects are disabled. Alternate staging hosts require `--allow-other-staging-host` and a `staging` hostname label; ensure any alternate target uses the same `hmp-staging` database.

## Prepare a public release

1. Create the GitHub OAuth App users will sign in through. In GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App**:
   - Name: `how many prompts?`
   - Homepage URL: `https://howmanyprompts.dev`
   - Authorization callback URL: `https://howmanyprompts.dev/` (device flow does not use it, but GitHub requires one)
   - Enable **Device Flow** in the app settings after creation
   - Enable expiring user tokens when GitHub offers the option; the CLI stores and uses the refresh token
2. Put only the public client ID in `DEFAULT_GITHUB_CLIENT_ID` in `cli/src/paths.mjs`. Never put the client secret in the CLI or repository. The device flow does not need it.
3. Run the release check:

   ```bash
   npm run release:check
   ```

4. Apply server migrations when they changed, then deploy the server:

   ```bash
   cd server
   npx wrangler d1 migrations apply hmp --remote
   npx wrangler deploy
   ```

5. Commit and push the release commit, then publish npm and tag the release:

   ```bash
   npm publish --workspace cli --access public
   git tag v1.0.0
   git push origin main --tags
   ```

Version 1 supports public GitHub repositories. The device-flow sign-in intentionally requests no repository scope. It can read public repository metadata and the caller's permission fields. Private and non-GitHub repositories are not counted.

## Environment variables

| Variable | Default | Use |
|---|---|---|
| `HMP_HOME` | `~/.how-many-prompts` | Dedicated folder for the queue, state, staged CLI and hook; do not reuse a general-purpose folder |
| `HMP_SERVER` | `https://howmanyprompts.dev` | Server for uploads, saved at install |
| `HMP_GITHUB_CLIENT_ID` | empty | GitHub OAuth App client ID for `hmp login` |
| `HMP_ALLOW_GH_CLI_TOKEN` | unset | Development-only opt-in to use the broader `gh auth token` fallback |
| `HMP_ALLOW_FILE_TOKEN` | unset | Linux-only opt-in to store the token in a user-only plaintext fallback file when Secret Service is unavailable |
| `HMP_ALLOW_INSECURE_HTTP` | unset | Opt-in to non-loopback plaintext HTTP endpoints; use only on a trusted private network |
| `HMP_KEYCHAIN_SERVICE` | `how-many-prompts` | OS credential entry name; use a separate value in tests |
| `HMP_NO_SYNC` | unset | Set to `1` to stop automatic background uploads while debugging |
| `HMP_NO_BROWSER` | unset | Set to `1` to print the GitHub sign-in URL without opening a browser |
