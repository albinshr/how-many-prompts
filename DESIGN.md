# how-many-prompts: design

A README badge that shows how many AI prompts went into a project. It updates automatically from any supported coding agent. Version 1 supports public GitHub repositories; private and non-GitHub repositories are not counted.

```md
[![prompts](https://howmanyprompts.dev/github/OWNER/REPO.svg)](https://howmanyprompts.dev/github/OWNER/REPO)
```

## Principles

- One command to install, one paste to add the badge. No manual updates.
- The hook never blocks or slows down an agent.
- Prompt text never leaves the machine.
- Private and non-GitHub repos are not counted.
- Only people with push access can add to a repo's count.

## Install

```bash
npx -y how-many-prompts
```

1. Sign in with GitHub (OAuth device flow with no repository scope in v1).
2. Add a hook to each installed agent's user-level config, without overwriting existing hooks.
3. Backfill past prompts from agent transcripts where available.
4. Print the badge snippet for the current repo.

| Command | What it does |
|---|---|
| `hmp` | Install or repair hooks, sign in, print the badge |
| `hmp login` | Sign in and upload waiting prompts |
| `hmp logout` | Remove the GitHub token from this machine |
| `hmp status` | Sync state and links for this repo |
| `hmp ignore` | Never count this repo |
| `hmp uninstall` | Remove only the hooks we added |
| `hmp version` | Print the CLI version |

## Supported agents

| Agent | Hook | Config |
|---|---|---|
| Claude Code | `UserPromptSubmit` | `~/.claude/settings.json` |
| Codex | `UserPromptSubmit` | `~/.codex/hooks.json` |
| Cursor | `beforeSubmitPrompt` | `~/.cursor/hooks.json` |
| Devin Desktop / Devin CLI | `UserPromptSubmit` | `~/.config/devin/config.json` |
| Windsurf (no Devin installed) | `pre_user_prompt` | `~/.codeium/windsurf/hooks.json` |
| Gemini CLI | `BeforeAgent` | `~/.gemini/settings.json` |

Verified:

- Devin runs the hooks in `~/.claude/settings.json`, its own config and the Windsurf file for the same prompt. All three get the same per-turn id (`prompt_id`, or `execution_id` in the Windsurf format), so `turn_id` collapses them into one count.
- The Devin and Windsurf payloads have no `cwd`. The hook runs in the project root, and `DEVIN_PROJECT_DIR` is set.
- Inside a Devin environment, Codex, Cursor, and Gemini CLI hooks keep their own attribution and repository. Devin's Claude-compatible hook counts as Devin.
- Cursor tracking depends on the `beforeSubmitPrompt` hook. Headless `cursor-agent -p` runs do not emit it, so they are not counted.
- Codex asks the user to trust a new hook once before it runs it.

A prompt is a message a person submitted. Tool results, subagent turns and retries don't count.

## Data flow

```
prompt -> hook runs `hmp track` (exits 0 at once) -> local queue (~/.how-many-prompts/)
  -> public GitHub repo:  background upload -> push-access check -> count +1
  -> private/non-GitHub:  ignored
```

Event sent to the server:

```json
{ "project": "github:123456789", "agent": "claude-code", "turn_id": "<hash>", "ts": "2026-12-03T18:34:00Z" }
```

`turn_id` removes duplicates. The queue retries until it is online again, so nothing is lost.

## Project identity

- The ID is GitHub's numeric repo ID (`github:<id>`), resolved from `origin`. It survives renames and transfers.
- Prompts in a repo with no remote wait in the queue until a remote exists.

## Privacy and trust

- The server stores counts only: per project, agent and day. It does not store GitHub logins for display.
- Private and non-GitHub repos are never sent.
- The auth token uses native credential protection: macOS Keychain, Linux Secret Service, or Windows DPAPI. Linux systems without Secret Service use a user-only `0600` file inside `~/.how-many-prompts` only when `HMP_ALLOW_FILE_TOKEN=1` is set.
- An event counts only if the sender has push access to a public repo (checked through the host API, cached for 24 hours, so permission and visibility changes can take up to 24 hours to apply).
- Counts are self-reported. Push access blocks random outsiders, but a maintainer can still fabricate events. Treat counts and leaderboards as approximate signals, not proof of work.
- Work on a fork counts toward the fork.

## Badge

- An SVG from our server. The number is shortened (`1.2k`), and an untracked project gets a "not tracked" badge instead of a broken image.
- The badge links to a project page with the exact total and agent breakdown.

### Visual

A two-tone violet badge: deep violet label with a prompt-bubble icon, brighter violet count.

| Part | Value |
|---|---|
| Label background | `#4A2AA8` (deep violet) |
| Value background | `#6E44FF` (prompt violet), white text at 5.3:1 contrast |
| Not tracked value | `#9f9f9f`, label side unchanged |
| Label text | `prompts` |
| Value text | the count only, e.g. `1.2k` |
| Font | Verdana 11px, the shields.io metrics, so it sits level with other badges |

Why: in a typical row (build green, shields blue, orange, red, grey labels) it is the only badge coloured on both halves, and no common badge uses violet. The darker label and brighter value keep the label/value split readable on light and dark GitHub themes.

Icon: a 14×14 speech bubble with a `>` chevron, so it reads as "prompt" for chat agents and terminal agents alike. White bubble, chevron cut out in the label colour:

```svg
<path fill="#fff" d="M3 2.5h8a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2H7.2L4.5 13.2V11H3a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2z"/>
<path fill="none" stroke="#4A2AA8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M5.2 5l2.1 1.75L5.2 8.5"/>
```

Number format, always rounded down so the badge never overstates:

| Count | Shown |
|---|---|
| 0 to 999 | exact (`7`, `342`) |
| 1,000 to 9,999 | one decimal, `.0` dropped (`1.2k`, `3k`) |
| 10,000 to 999,999 | whole thousands (`48k`) |
| 1,000,000 and up | one decimal (`1.3M`) |

Styles, chosen with `?style=`, the same names as shields.io:

- `flat` (default): 20px high, 3px radius, light gradient and text shadow.
- `flat-square`: 20px, square corners, no gradient.
- `for-the-badge`: 28px, square, uppercase, letter-spaced label, bold count.

Reference SVGs: `design/badge/svg/`, rendered by `design/badge/generate.mjs`.

## Website

The website uses one restrained palette on the 60/30/10 rule: neutral paper for about 60% of the visual field, ink for about 30%, and prompt violet only for the remaining 10% (links, ranks, focus, data and the badge). Muted text and borders are tints of those tokens, not extra hues.

| Role | Light | Dark |
|---|---|---|
| Paper (60%) | `#FAFAF8` | `#14131A` |
| Ink (30%) | `#1E2028` | `#F4F3EE` |
| Prompt violet (10%) | `#6E44FF` | `#9A82FF` |

The OS light or dark preference is the default. The same primary-navigation sun/moon icon appears on every page, including the homepage. It stores `hmp_theme` in a first-party cookie as an explicit override, and the server renders `data-theme` only for that override. CSS `prefers-color-scheme` chooses the unconfigured theme and which opposite-mode icon is visible; no JavaScript is required, so the pages keep scripts limited to the one SHA-256-hashed copy helper on the homepage (`script-src 'sha256-…'`). Dark mode remaps the same three roles rather than introducing a second palette. When reduced motion is not requested, same-origin navigations use a restrained cross-document fade and the typed color tokens interpolate where supported. Other browsers keep the normal instant navigation.

### Site UX

The layout borrows scanning behavior from GitHub Trending while keeping the existing visual system:

- Each board starts with a plain title and one line of context.
- Controls sit directly above the rows they affect.
- Time windows are normal links. Project search is a server-side GET form; no JavaScript or client-only state.
- Search text is preserved when the time window changes, and each search is cached separately.
- Rows stay text-first and predictable: rank, name, then a right-aligned tabular count.
- No cards, shadows, gradients, extra accent colors, or decorative motion.

The homepage is a single-action install page. The agent prompt is primary, the direct `npx -y how-many-prompts` command is secondary, and the live count plus privacy note sit below as compact proof. It intentionally omits the footer to reduce choices; persistent navigation still carries the same theme control as the other pages.

Pages use a viewport-height shell. Long board and project rows scroll inside keyboard-focusable regions, so the document itself stays one page. Project pages stay sparse: repository title, badge and exact-count widgets, then the agent breakdown. They omit history charts, project ids, and footers.

## Leaderboards

- `/leaderboards/projects` ranks public GitHub projects by counted prompts. `/leaderboards/agents` ranks agents by aggregate counted prompts across those projects.
- Both boards support `?window=today`, `?window=week`, `?window=month` and `?window=all`; this month is the default. `?window=7d` and `?window=30d` remain as aliases for old links.
- The projects board also supports `?q=text`, a case-insensitive substring search of up to 100 characters. The query is preserved when changing time windows.
- The homepage is install-focused and does not repeat the project leaderboard.
- Count rows do not carry user identities. GitHub identity is used only for sign-in, push-access verification and abuse limits.

## Backend

Cloudflare Workers with D1, in `server/`.

- Workers run as isolates, so there are no cold starts. A badge view is one Worker request answered from the edge cache (`max-age=60`); D1 is read only on a cache miss. Tracked project pages use a five-second edge cache. Untracked project pages use `no-store`, so a new install can appear immediately.
- Counters are atomic without Durable Objects. D1 runs all writes on one SQLite primary, and each upload is one `db.batch()` transaction: increment the count and total only if the `turn_id` is new, then record the `turn_id`.
- The CLI uploads at most 10 events per request so a normal upload fits the Workers Free D1 statement limit. The server accepts up to 200 events and 5 projects per request for compatibility.
- Ingest is capped at 2,000 valid event attempts per contributor per UTC day. A rate-limited client keeps its queue and retries later, so events are delayed rather than dropped.
- The server never stores a host token. It keeps a hash of it mapped to the user id, plus push-access results, each for 24 hours. Invalid bearer-token hashes are kept for 30 minutes to prevent repeated GitHub fanout. Hourly pruning deletes expired rows, rate-limit rows after their UTC day, and dedupe hashes after 90 days.
