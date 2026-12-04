# how many prompts?

[![prompts](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg)](https://howmanyprompts.dev/github/albinshr/how-many-prompts)

see how many prompts were sent per project

## Badge

Run `npx how-many-prompts` in your repo. It prints the snippet for that repo:

```md
[![prompts](https://howmanyprompts.dev/github/OWNER/REPO.svg)](https://howmanyprompts.dev/github/OWNER/REPO)
```

Add `?style=flat-square` or `?style=for-the-badge` to the image URL for the other styles:

| Style | Preview |
|---|---|
| `flat` (default) | ![flat](design/badge/svg/flat.svg) |
| `flat-square` | ![flat-square](design/badge/svg/flat-square.svg) |
| `for-the-badge` | ![for-the-badge](design/badge/svg/for-the-badge.svg) |
| not tracked | ![not tracked](design/badge/svg/not-tracked.svg) |

## Develop and test

You need Node 18 or newer (the repo is developed on Node 24) and git. The local server runs on wrangler, which `npm install` installs.

```bash
npm install
npm test
```

`npm test` runs three suites: the badge renderer against the reference SVGs in `design/badge/svg/`, the server on a local D1 database with GitHub and GitLab mocked, and the CLI. The CLI tests use temp folders and throwaway keychain entries, so they don't touch your agent configs or your real login.

### Run the server locally

```bash
cd server
npx wrangler d1 migrations apply hmp --local
npx wrangler dev
```

The server listens on http://localhost:8787. Try these pages:

- `/github/OWNER/REPO.svg` for the badge (`?style=flat-square` or `?style=for-the-badge` for the other styles)
- `/github/OWNER/REPO` for the project page
- `/github/torvalds/linux.svg` for the "not tracked" badge

### Try the CLI against the local server

These commands use a scratch data folder so your real `~/.how-many-prompts` stays empty. They do add our hook to the agent configs on your machine. Run the uninstall at the end to put them back exactly as they were.

1. Sign in. No GitHub App exists yet, so `hmp login` can't run the device flow. For local testing, store your `gh` token where the CLI looks for it. Run this from the repo root:

   ```bash
   gh auth token | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",async()=>{const {setToken}=await import("./cli/src/auth.mjs");setToken("github",JSON.stringify({access_token:s.trim()}))})'
   ```

2. Install the hooks and point them at the local server. Run this inside a GitHub repo you can push to:

   ```bash
   export HMP_HOME=/tmp/hmp-dev HMP_SERVER=http://localhost:8787
   node /path/to/how-many-prompts/cli/bin/hmp.mjs
   ```

   It prints which agents got a hook and the badge snippet for the repo.

3. Send one prompt from Claude Code, Codex, Cursor, Devin or Gemini CLI in that repo. Then check the result:

   ```bash
   node /path/to/how-many-prompts/cli/bin/hmp.mjs status
   curl -s "http://localhost:8787/github/OWNER/REPO.svg?nocache=$RANDOM"
   ```

   The badge allows 60 seconds of caching. The `nocache` parameter skips it.

4. Private repos: in a private repo, `status` shows the prompt under `local only` and the badge stays "not tracked". Run `hmp publish` to upload it.

5. Clean up:

   ```bash
   node /path/to/how-many-prompts/cli/bin/hmp.mjs uninstall
   security delete-generic-password -s how-many-prompts -a github
   rm -rf /tmp/hmp-dev
   ```

   Keep `HMP_HOME` set when you run the uninstall. It reads its backups from that folder. The `security` command removes the token on macOS.

### Environment variables

| Variable | Default | Use |
|---|---|---|
| `HMP_HOME` | `~/.how-many-prompts` | Where the queue, state and hook live |
| `HMP_SERVER` | `https://howmanyprompts.dev` | Server for uploads, saved at install |
| `HMP_GITHUB_CLIENT_ID` | empty | GitHub App client ID for `hmp login` |
| `HMP_GITLAB_CLIENT_ID` | empty | GitLab app client ID for `hmp login gitlab` |
