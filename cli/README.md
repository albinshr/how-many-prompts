# how many prompts?

Count the AI prompts behind your project. One command sets up tracking in Claude Code, Codex, Cursor, Devin and Gemini CLI. Prompt text never leaves your machine.

## Install

Requirements: Node 24.22.2 or newer with OpenSSL 3.5 or newer, git, and macOS, Linux or Windows.

```bash
npx -y how-many-prompts
```

Version 1 supports public GitHub repositories. Private and non-GitHub repositories are not counted. GitHub permission and visibility checks are cached for up to 24 hours.

The installer signs you in with GitHub, adds a non-blocking hook to supported coding agents without overwriting existing hooks, backfills past prompts where transcripts are available, and prints the badge snippet for the current repository. Paste the badge into your README once.

## Use

Use your coding agent as usual. Each prompt you type updates the count in the README badge. Click the badge to see the exact count and agent breakdown on the website.

The badge image is cached for up to one minute, and GitHub's image proxy can add another cache layer. Project pages are cached for up to five seconds.

## Commands

```text
hmp login      sign in and upload waiting prompts
hmp logout     remove the GitHub token from this machine
hmp status     show sync state and links for this repo
hmp ignore     never count this repo
hmp uninstall  remove only the hooks added by hmp
hmp version    print the CLI version
```

Only the agent name, project id, timestamp and a one-way turn hash are uploaded. Prompt text is never uploaded. Your GitHub token is used to verify identity and push access. The server never stores the raw token, only a SHA-512 hash of it. Count rows do not include user identities.

Tokens are stored in macOS Keychain, Linux Secret Service when available, Windows DPAPI, or, only when `HMP_ALLOW_FILE_TOKEN=1` is set, a user-only `0600` fallback file on Linux systems without Secret Service. Read the full privacy notice at <https://howmanyprompts.dev/privacy>.

Documentation and source: <https://github.com/albinshr/how-many-prompts>
