# how many prompts?

[![prompts](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg)](https://howmanyprompts.dev/github/albinshr/how-many-prompts)

Count the AI prompts behind your project. One command sets up tracking in Claude Code, Codex, Cursor, Devin and Gemini CLI. Prompt text never leaves your machine.

## Install

Paste this prompt into your coding agent and it will do the setup for you:

```text
Install how-many-prompts in this repository. Run `npx how-many-prompts` in the repo root and follow what it prints. When it shows a GitHub sign-in URL and code, show them to me and wait while I sign in, then let the command finish. When it prints the README badge snippet, paste the snippet at the top of this repo's README.md.

```

Requirements: Node 18 or newer, git, and macOS, Linux or Windows.

```bash
npx how-many-prompts
```

The installer signs you in with GitHub, adds a non-blocking hook to supported coding agents without overwriting existing hooks, backfills past prompts where transcripts are available, and prints the badge snippet for the current repository. Paste the badge into your README once.

## Use

Use your coding agent as usual. Each prompt you type updates the count in the README badge. Click the badge to see the exact count, recent history, and agent split on the website.

The badge image is cached briefly, so a new prompt can take a minute to appear in the README. The project page is not cached.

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

Only the agent name, project id, timestamp and a one-way turn hash are uploaded. The prompt text is never uploaded. Your GitHub username may appear on the public users leaderboard. Your GitHub token is used to verify your identity and push access. The server never stores the raw token, only a SHA-256 hash of it.

Tokens are stored in macOS Keychain, Linux Secret Service when available, Windows DPAPI, or a user-only `0600` fallback file on Linux systems without Secret Service.

## Uninstall

```bash
hmp uninstall
```

This removes only hooks added by `hmp` and restores prior hook configuration. Prompt data remains in `~/.how-many-prompts`. Run `hmp logout` to remove the GitHub token from this machine.

## Development

See `DEVELOPMENT.md` for local setup and release steps. See `ARCHITECTURE.md` for the proposed minimum-resource architecture. See `OPERATIONS.md` for production cost, limits, and abuse controls.
