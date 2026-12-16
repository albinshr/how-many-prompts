# how many prompts?

[![prompts](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg)](https://howmanyprompts.dev/github/albinshr/how-many-prompts)

Count the AI prompts behind your project. One command sets up tracking in Claude Code, Codex, Cursor, Devin and Gemini CLI. Prompt text never leaves your machine.

Each prompt you type into your coding agent updates a README badge. The badge links to a project page with the exact count and a breakdown by agent. Leaderboards on [howmanyprompts.dev](https://howmanyprompts.dev) rank public repositories and agents.

## What it looks like

![The how many prompts? homepage](docs/images/homepage.png)

Add the badge to your README once. It shows the running total for your repository:

![A project page showing the exact count and agent breakdown](docs/images/project-page.png)

## Install

Paste this prompt into your coding agent:

```text
Install how-many-prompts in this repository. Run `npx -y how-many-prompts` in the repo root and follow what it prints. If it shows a sign-in URL and code, show them to me and wait for me to finish signing in. When it prints a README badge snippet, add it as the README banner: on its own line directly below the main project title and before the description.
```

Or run it yourself. Requirements: Node 24.22.2 or newer with OpenSSL 3.5 or newer, git, and macOS, Linux or Windows.

```bash
npx -y how-many-prompts
```

The installer signs you in with GitHub, adds a non-blocking hook to supported coding agents without overwriting existing hooks, backfills past prompts where transcripts are available, and prints the badge snippet for the current repository:

```markdown
[![prompts](https://howmanyprompts.dev/github/OWNER/REPO.svg)](https://howmanyprompts.dev/github/OWNER/REPO)
```

Paste the badge into your README once. Version 1 supports public GitHub repositories.

## Use

Use your coding agent as usual. Each prompt you type updates the count in the README badge. Click the badge to see the exact count and agent breakdown on the website.

The badge image is cached for up to one minute, and GitHub's image proxy can add another cache layer. Project pages are cached for up to five seconds.

### Badge styles

Three styles via the `?style=` parameter. Default is `flat`.

| Style | Badge |
| --- | --- |
| `flat` | ![flat badge](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg?style=flat) |
| `flat-square` | ![flat-square badge](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg?style=flat-square) |
| `for-the-badge` | ![for-the-badge badge](https://howmanyprompts.dev/github/albinshr/how-many-prompts.svg?style=for-the-badge) |

```markdown
![prompts](https://howmanyprompts.dev/github/OWNER/REPO.svg?style=for-the-badge)
```

### Agent attribution

Project pages show separate counts for Claude Code, Codex, Cursor, Devin, and Gemini CLI under **Agents used**. Each count identifies the coding agent that reported the prompt. Model names are not collected or displayed.

- Codex, Cursor, and Gemini CLI keep their own attribution and repository when run from a Devin environment. Devin's Claude-compatible hook counts as Devin.
- Legacy Windsurf hooks count as Devin and are installed only when the Devin configuration directory is absent.
- Cursor tracking depends on the `beforeSubmitPrompt` hook. Headless `cursor-agent -p` runs do not emit it, so they are not counted.
- Past prompts are backfilled from Claude Code and Codex transcripts only. Other supported agents count new prompts after installation.

## Website

![The projects leaderboard](docs/images/projects-leaderboard.png)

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

## Privacy and safety

hmp never uploads, stores, or sells prompt text. Event uploads contain the agent name, project id, timestamp, and a turn ID hash. Published counts have no user identity or prompt content. The server temporarily stores deduplication, identity, access-check, and rate-limit data as described in the privacy notice.

Your GitHub token is sent over HTTPS to verify your identity and push access. The server never stores the raw token. It caches a SHA-512 token hash and your numeric GitHub user id for up to 24 hours, or an invalid-token marker for 30 minutes. Hourly cleanup deletes expired rows.

Turn hashes use SHA-256 over turn identifiers, never prompt text. Hashes can be checked against guessed inputs. We do not claim end-to-end post-quantum protection: transport security depends on the TLS algorithms negotiated by the CLI, Cloudflare, and GitHub.

Tokens are stored in macOS Keychain, Linux Secret Service when available, Windows DPAPI, or, only when `HMP_ALLOW_FILE_TOKEN=1` is set, a user-only `0600` fallback file on Linux systems without Secret Service. Read the full privacy notice at <https://howmanyprompts.dev/privacy>.

## Uninstall

```bash
hmp uninstall
```

This removes only hooks added by `hmp` and restores prior hook configuration. Prompt data remains in `~/.how-many-prompts`. Run `hmp logout` to remove the GitHub token from this machine.

## Development

See `DEVELOPMENT.md` for local setup and release steps. See `ARCHITECTURE.md` for the proposed minimum-resource architecture. See `OPERATIONS.md` for production cost, limits, and abuse controls. See `AGENTS.md` for the constraints coding agents should preserve.
