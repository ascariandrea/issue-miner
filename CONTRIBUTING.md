# Contributing to issue-miner

Thanks for your interest! Bug reports, docs fixes, new QA adapters and tracker integrations are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Security problems: do **not** open a public issue, see [SECURITY.md](SECURITY.md).

## Setup

```bash
git clone https://github.com/ascariandrea/issue-miner.git
cd issue-miner
pnpm install
pnpm test
```

Node.js ≥ 24 and pnpm are required.

The code is moving to TypeScript and runs compiled: `pnpm build` writes `dist/` from `lib/`, `tui/` and `adapters/command/` (`pnpm install` builds it, and git hooks rebuild it after a pull or a branch switch). `bin/issue-miner.js` loads `dist/` and warns when the source is newer than the build. `pnpm typecheck` checks the `.ts` files; JS files are compiled as they are until they are converted.

The tests are offline: they use a fake agent CLI, a fake `gh` and a fake QA run against temporary git repos, and never call Linear or GitHub.

## Making a change

1. Branch off `main`.
2. Keep changes focused; one concern per PR.
3. Add or update tests:
   - unit tests in `test/*.test.mjs`,
   - lifecycle behaviour in `test/lifecycle.e2e.mjs`, using the harness in `test/helpers/e2e.mjs`.
4. Update `README.md`, `docs/` and `CHANGELOG.md` (under "Unreleased") when behaviour, config or commands change.
5. Run `pnpm test` and make sure it passes.
6. Use [Conventional Commits](https://www.conventionalcommits.org) for commit messages and the PR title (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `build:`, `ci:`). [commitlint](https://commitlint.js.org) checks them: `pnpm install` sets up a `commit-msg` hook (husky), and CI checks every commit of a PR and its title. Config: `commitlint.config.js`.

## Code layout

| Path | What |
|------|------|
| `bin/issue-miner.js` | CLI entry point: the command table and `main()` |
| `lib/commands/` | One module per command group: `watch` (the watch loop, `wait`), `status`, `logs`, `issue` (start, advance, pause…), `callbacks` (on-exit, qa-done, qa-provisioned, hook), `maintenance` (cleanup, supervise, reconcile, releases, missed/learn), `help` |
| `lib/cli/` | The flow the commands share: launching stages and transitions (`flow`), QA (`qa-flow`), releases (`release-flow`), PRs (`pr-flow`), the supervisor (`supervise`), formatting (`util`) |
| `lib/on-exit.js` | What each stage's exit leads to: `TRANSITIONS` and the stage handlers |
| `lib/` | Core modules: config, Linear client, lifecycle state, prompts, spawner, jobs, QA core |
| `lib/qa-adapter.js`, `adapters/` | The QA adapter loader and the built-in adapters ([docs/qa-adapters.md](docs/qa-adapters.md)) |
| `tui/` | The Ink dashboard |
| `test/` | Tests and the e2e harness |

## Style

- ES modules, no build step, no TypeScript.
- Prefer small pure functions that tests can call directly; keep side effects (spawning, network, files) at the edges.
- Comments explain *why*, not *what*.
- Prompts sent to agents are product surface: keep them precise and test the lines other code depends on.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By taking part you agree to it.
