# Security policy

## Reporting a vulnerability

Use GitHub private vulnerability reporting: <https://github.com/albinshr/how-many-prompts/security/advisories/new>

Do not open a public issue for a vulnerability. Do not include GitHub tokens, prompt text, private repository names, or secret file contents in the first report. Maintainers will ask for reproduction details through the private advisory if needed.

## Supported versions

Only the latest npm release of `how-many-prompts` receives security fixes.

## Sensitive areas

Reports are especially important for:

- prompt text or private repository data leaving the user's machine
- credential storage or transmission problems
- hook installation or uninstallation damaging user configuration
- server-side authorization, injection, or count-integrity bypasses
