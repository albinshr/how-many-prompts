# how many prompts?

[![prompts](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg)](https://howmanyprompts.dev/github/albinshr/how-many-prompts)

Count the AI prompts behind your project. One command sets up tracking in Claude Code, Codex, Cursor, Devin and Gemini CLI. Prompt text never leaves your machine.

## Install

Paste this prompt into your coding agent:

```text
Install how-many-prompts in this repository. Run `npx how-many-prompts` in the repo root and follow what it prints. If GitHub sign-in appears, show me the URL and code and wait. When it prints the README badge snippet, add it near the top of README.md.
```

Requirements: Node 18 or newer, git, and macOS, Linux or Windows.

```bash
npx how-many-prompts
```

The installer signs you in with GitHub, adds a non-blocking hook to supported coding agents without overwriting existing hooks, backfills past prompts where transcripts are available, and prints the badge snippet for the current repository. Paste the badge into your README once.

## Use

Use your coding agent as usual. Each prompt you type updates the count in the README badge. Click the badge to see the exact count and agent breakdown on the website.

The badge image is cached for up to one minute, and GitHub's image proxy can add another cache layer. Project pages are cached for up to five seconds.

## Website

The projects leaderboard ranks public repositories today, this week, this month, or all time. Use the search box to filter projects without losing the selected time window. Project pages show the exact count and agent breakdown. The agents leaderboard uses the same time windows.

## Commands

```text
hmp login      sign in and upload waiting prompts
hmp logout     remove the GitHub token from this machine
hmp status     show sync state and links for this repo
hmp ignore     never count this repo
hmp uninstall  remove only the hooks added by hmp
hmp version    print the CLI version
```

## What leaves your machine

Only the agent name, project id, timestamp and a one-way turn hash are uploaded. The prompt text is never uploaded. Your GitHub token is used to verify your identity and push access. The server never stores the raw token, only a SHA-256 hash of it. Count rows do not include user identities.

Tokens are stored in macOS Keychain, Linux Secret Service when available, Windows DPAPI, or, only when `HMP_ALLOW_FILE_TOKEN=1` is set, a user-only `0600` fallback file on Linux systems without Secret Service. Read the full privacy notice at <https://howmanyprompts.dev/privacy>.

## Uninstall

```bash
hmp uninstall
```

This removes only hooks added by `hmp` and restores prior hook configuration. Prompt data remains in `~/.how-many-prompts`. Run `hmp logout` to remove the GitHub token from this machine.

## Development

See `DEVELOPMENT.md` for local setup and release steps. See `ARCHITECTURE.md` for the proposed minimum-resource architecture. See `OPERATIONS.md` for production cost, limits, and abuse controls. See `AGENTS.md` for the constraints coding agents should preserve.
