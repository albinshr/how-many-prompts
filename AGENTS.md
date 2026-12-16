# Agent instructions

## Non-negotiables

- Keep the website server-rendered. The only script allowed is the homepage copy-prompt helper, whitelisted by `script-src` SHA-256 hash; no other JavaScript.
- Never upload or store prompt text. Never store raw GitHub tokens on the server.
- Preserve the visual tokens and palette in `DESIGN.md`. Do not add colors, shadows, gradients, card layouts, or a frontend framework.
- Keep hooks non-blocking and the local queue as the reliability boundary.
- Keep event acceptance shorter than dedupe retention by the allowed future clock skew: currently 89 days of event age plus 1 day of skew within 90 days of hash retention. Aggregate totals never expire.
- Local sync expires events older than 89 days before auth or repository lookup. Keep the CLI expiry aligned with server acceptance; do not add queue cleanup to the hook's append path.

## UX direction

- Use GitHub Trending as a behavioral reference while preserving the existing visual system: clear title, one line of context, controls directly above content, predictable rows, right-aligned tabular counts.
- Use normal links and server-side GET forms for filters. Preserve filter state across related controls and include filter state in cache keys.
- Keep the homepage a single-action install page. The agent prompt is primary; the direct command is secondary.
- Design each page to fit one viewport on common desktop and mobile sizes. Do not use `overflow:hidden` on `body` or clip content. Use the viewport-height flex shell, and put rows that exceed the remaining space in keyboard-focusable internal scroll regions.
- Keep tracked project pages minimal: repository title, badge and exact-count widgets, and breakdowns by agent. No chart, history, project id, footer, or per-user breakdown.
- Do not store user identity in count rows. Count rows are aggregate project/day/agent rows only.
- Keep copy plain, short, and specific. Empty states should say what happened and what to do next.

## Workflow

- For page changes, update `server/test/page.test.mjs` first or alongside the implementation.
- Run `npm test` before finishing. For server-only iteration, `npm -w server test` is enough.
- Use Node 24.22.2 or newer with OpenSSL 3.5 or newer. Run `npm audit signatures` for dependency trust and `npm run check:transport` for credential-free public TLS diagnostics; the transport check does not verify Worker egress or post-quantum certificate authentication.
- Keep diffs surgical. Do not change architecture, retention, privacy behavior, or the design system unless the user asks.
