# Security policy

## What issue-miner does on your machine

issue-miner launches coding agents (Claude Code by default) **unattended**, with:

- write access to the repositories under your `workspaceRoot`, and the ability to push branches and open PRs with your `gh` login;
- in the example config, `--permission-mode auto`, so tool calls are approved by Claude Code's auto-mode classifier instead of by you;
- your local CLI credentials, MCP servers, skills and hooks;
- your Linear API key (read, plus state/comment writes when `linearSync` is on).

Issue text, comments and PR content written by other people end up in agent prompts. Treat them as untrusted input: a malicious issue could try to steer an agent (prompt injection).

## Recommendations

- Run it under an account and on a machine whose access you are comfortable delegating; prefer fine-grained GitHub tokens scoped to the repos it works on.
- Keep `agent-settings.json` deny rules and extend them for your production tooling (deploys, secrets, databases, cloud CLIs).
- Protect `main` with required reviews; keep `merge.enabled` off until you trust the setup.
- Start with `maxConcurrent: 1`, the plan gate on, and `--max-budget-usd` set.
- Only assign issues from people you trust to the account issue-miner polls.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on this repository ([private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)). Do not open a public issue.

You can expect an acknowledgement within a week. Fixes are released as soon as they are ready, with credit to the reporter unless you prefer otherwise.

## Supported versions

Only the latest release receives security fixes while the project is 0.x.
