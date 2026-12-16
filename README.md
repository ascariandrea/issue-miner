# issue-miner

[![test](https://github.com/ascariandrea/issue-miner/actions/workflows/test.yml/badge.svg)](https://github.com/ascariandrea/issue-miner/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Turn your issue backlog into reviewed pull requests, unattended.**

issue-miner polls your tracker for issues assigned to you, routes each one to the right repository by its labels, and drives it through a full coding-agent lifecycle:

**triage → (plan + approval) → code → self-review ↔ fix → open PR → E2E QA ↔ fix → address review comments → merge**

Each stage runs in a fresh [Claude Code](https://claude.com/claude-code) session (other CLIs such as `opencode` or `aider` can be plugged in per stage), in its own git worktree, so your own checkout is never touched. By default the only human steps are **reviewing and merging the PR**, plus anything the agent flags as "needs you".

> **Status:** early (0.x). Linear is the only tracker supported today; the tracker layer is meant to grow (ClickUp and others). Interfaces may change between minor versions.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [E2E QA and adapters](#e2e-qa-and-adapters)
- [After the merge: releases](#after-the-merge-releases)
- [Seeing what's happening](#seeing-whats-happening)
- [One-off PR jobs](#one-off-pr-jobs)
- [Commands](#commands)
- [Configuration](#configuration)
- [Safety and guardrails](#safety-and-guardrails)
- [State files](#state-files)
- [Development](#development)
- [Limitations](#limitations)

## Features

- **Label routing:** a Linear label maps to a directory in your workspace (a monorepo or a folder of repos).
- **Triage first:** before writing code, the agent reads the comments, linked items, branches and PRs, and checks whether the issue is already done, on hold, or half done on an existing branch (which it then continues instead of restarting).
- **Self-review loop:** findings are graded `blocking` / `should-fix` / `nit`; anything above a nit is fixed before the PR is opened, up to `maxFixRounds`.
- **Pluggable E2E QA:** after the PR is open, a QA run tests it end to end; failures go back to a fix session. Where and how QA runs is an [adapter](docs/qa-adapters.md).
- **Review comments:** "changes requested" on the PR sends it to a fix session.
- **Stacked work:** an issue blocked by another whose PR is open and QA-checked starts on top of it instead of waiting for the merge (`stacking.enabled`).
- **Conflicts:** an open PR that conflicts with its base branch is rebased (`rebase.enabled`): a plain rebase when git manages, else a session resolves the conflicts; issue-miner pushes with `--force-with-lease`.
- **Optional plan gate and auto-merge:** approve a plan before coding; merge once an approver gives the OK on the current head.
- **Release follow-up:** after the merge, waits for each deploy (staging on merge, production on the release that contains the change), runs short monitoring checks and flags regressions; one key drafts a revert or fix PR.
- **Linear sync:** workflow states follow the lifecycle, plus an optional status comment edited in place.
- **Observability:** live activity feed, per-session logs, cost per issue, a TUI dashboard with a timeline, and session summaries.
- **Repo conventions:** sessions start in the repo's worktree, so its `CLAUDE.md` / `AGENTS.md`, hooks, skills and review/PR skills apply.

## Requirements

- Node.js ≥ 24 and [pnpm](https://pnpm.io)
- [Claude Code](https://claude.com/claude-code) (`claude`), logged in
- [GitHub CLI](https://cli.github.com) (`gh`), logged in with access to your repos
- git
- A Linear personal API key (Linear → Settings → Security & access → Personal API keys)
- macOS or Linux. The `iterm` / `terminal` modes and notifications are macOS-only; `headless` and `inline` work everywhere.

## Quick start

```bash
git clone https://github.com/ascariandrea/issue-miner.git
cd issue-miner && pnpm install   # also builds dist/ (TypeScript → JS)

# creates config.json, .env and state/ here (installed as a package: in ~/.issue-miner)
node bin/issue-miner.js init
#   .env:          LINEAR_API_KEY (or put it in <workspaceRoot>/.env)
#   config.json:
#     workspaceRoot: the folder holding your repos (default for a clone: its parent folder)
#     teamKey:       your Linear team key
#     labelMap:      Linear label → directory under workspaceRoot
#     linearSync.stateMap: lifecycle state → your Linear workflow state names

# check routing and workflow states against Linear (read-only)
node bin/issue-miner.js debug

# run
node bin/issue-miner.js watch          # foreground loop with a live feed
node bin/issue-miner.js tui            # dashboard
```

**Where your files live.** Run from a clone, `config.json`, `.env` and `state/` sit in the clone. Installed as a package, they go in `~/.issue-miner/`, because upgrades replace the package folder. `ISSUE_MINER_HOME` points anywhere else. Outside a clone, `workspaceRoot` must be set in `config.json`.

### First run: one issue, end to end

Start small: one issue you know well, one session at a time.

```bash
# in config.json: "maxConcurrent": 1
node bin/issue-miner.js watch --only ENG-123 --until handoff
```

It triages the issue, codes it in its own worktree, reviews and fixes its work, opens a **draft** PR and stops when the PR is ready for you (`--until handoff`). Nothing is merged unless you approve it. `node bin/issue-miner.js tui` in another terminal shows it live (`?` lists the keys).

### What it costs

Every stage is a Claude Code session, so an issue costs what its sessions cost: on an API key that is billed per token; on a Claude subscription it counts against your plan's 5-hour and 7-day limits. In our use an issue took roughly $3–20 of tokens end to end, most of it in the review ↔ fix and QA loops. `issue-miner cost` shows the real figures per issue and stage, `stageModels` puts cheaper models on the simple stages, `qa.budgetUsd` caps a QA run, and `usageGate` holds new sessions near a plan limit.

Optionally put it on your `PATH`: `ln -sf "$PWD/bin/issue-miner.js" ~/.local/bin/issue-miner`.

To run it in the background on macOS: `issue-miner up` (the town and `watch`) started at login and restarted if it stops; it pauses while the laptop sleeps. Its output goes to `state/up.log`. The job's PATH is your shell's when you ran `init --launchd`, with the running `node` first: after switching Node version (fnm, nvm), run `init --launchd --force` again.

```bash
node bin/issue-miner.js init --launchd    # writes ~/Library/LaunchAgents/dev.issue-miner.plist
launchctl load ~/Library/LaunchAgents/dev.issue-miner.plist
launchctl unload ~/Library/LaunchAgents/dev.issue-miner.plist   # to stop it (a plain kill is restarted)
```

Run either the background job or `watch` / `town` / `up` by hand, not both: two pollers would race on the same `state/` files, and two towns on the same port.

## How it works

```
 poll → queued
          │  watch (auto) / start
          ▼
     ┌──────────┐  planGate on   ┌────────────────────┐  label "agent:approved"
     │ planning │ ─────────────▶ │ awaiting-approval  │ ─── or `approve <ID>` ───┐
     └──────────┘                └────────────────────┘                          │
          │ planGate off (default)                                               │
          ▼                                                                      │
     ┌──────────┐ ◀──────────────────────────────────────────────────────────────┘
     │  coding  │  implement + commit (own worktree/branch, no push)
     └────┬─────┘
          ▼
     ┌───────────┐  blocking issues, round < maxFixRounds   ┌─────────┐
     │ reviewing │ ───────────────────────────────────────▶ │ fixing  │──┐
     └────┬──────┘ ◀─────────────────────────────────────────┴─────────┘  │
          │ clean, or cap reached (open findings listed in PR body)        │
          ▼                                                                │
     ┌────────────┐                                                        │
     │ opening-pr │  push + gh pr create ("Fixes <ID>")                    │
     └────┬───────┘                                                        │
          │ qa.enabled                                                     │
          ▼                                                                │
     ┌─────────────┐  skip (nothing to QA)    ┌──────────┐                 │
     │ qa-briefing │ ───────────────────────▶ │          │                 │
     └────┬────────┘                          │          │                 │
          │ brief written (adapter may create an env first: qa-provisioning)
          ▼                                   │          │                 │
     ┌────────────┐  PASS                     │ pr-open  │ ◀── pr-fixing ◀─┤ CHANGES_REQUESTED
     │ qa-running │ ────────────────────────▶ │          │      (address    │ (watch detects)
     └────┬───────┘  FAIL at cap / BLOCKED ─▶ │ (human   │       + push)    │
          │ FAIL, round < maxQaRounds         │  review) │                 │
          ▼                                   └────┬─────┘                 │
     ┌───────────┐                                 │ merged                │
     │ qa-fixing │ ──▶ back to qa-briefing         ▼                       │
     └───────────┘                            ┌─────────┐                  │
                                              │ merged  │  worktree removed, onMerged hook
                                              └─────────┘
```

- **Agent stages** (`triaging`, `planning`, `coding`, `reviewing`, `fixing`, `opening-pr`, `qa-briefing`, `qa-fixing`, `pr-fixing`) each run one fresh agent session. When it exits, `issue-miner on-exit <ID>` advances the state and launches the next stage.
- **Review** (`reviewing`, and `review` jobs) runs the `/code-review` skill and grades every finding: `blocking` (bug, wrong side effect, data-integrity risk, security, unmet acceptance criterion), `should-fix` (anything a user, operator or the data could notice) or `nit`. Any `blocking` or `should-fix` finding sends the branch to `fixing`, which also fixes cheap nits (`review.fixNits`). The review after a fix round is a follow-up: it verifies the previous findings and reads the fix commits in full (`git diff <reviewed head>..HEAD`), checking that comments, docs and descriptions match the code and that contracts the new tests pin are sound, and runs the touched unit tests when it can, without re-reviewing the whole branch, on `stageModels["re-reviewing"]`. Generated files are never edited by hand: a branch that changes one matching `review.generatedPaths`, or a bot-owned one (most of its recent commits on the default branch by a `[bot]` or `review.botAuthors` account, e.g. API docs a workflow regenerates), gets a blocking "revert it" finding whatever the reviewer said. A finding marked `needsHuman` (secrets, missing access, a product decision) skips the fix round and is listed under "Needs a person" in the PR body.
- **Safety:** a stage that exits non-zero (crash, budget cap, Ctrl-C) never auto-advances. The issue gets an `attention` flag, a notification and a "Needs you" line on Linear. Fix the cause, then `issue-miner start <ID>` re-runs the stage.
- **Stacked work** (`stacking.enabled`): a Linear blocker normally holds an issue until it is merged or done. With stacking, a blocker that issue-miner tracks no longer blocks once its PR is open, its E2E QA ended `PASS`, `PARTIAL` or `SKIPPED` (any open PR when QA is off) and nothing runs on it; the Queue tab and `list` say "stacks on ENG-1 (pr-open, QA PASS)". In the **same repo** the issue's branch starts from the blocker's PR branch, its sessions are told what is the blocker's and what is theirs (reviews diff against the blocker branch), and its PR targets the blocker's branch with "Stacked on …: merge that one first". In **another repo** it starts from the default branch and is written against the blocker's PR. Auto-merge never merges a stacked PR before its blocker. `watch` keeps the stack in step: when the blocker's branch gets new commits or is rewritten, the stacked branch's own commits are rebased onto it (`git rebase --onto`); when the blocker is merged (squash merges included), they are rebased onto its base and the PR is retargeted there (`gh pr edit --base`); conflicts go to a `pr-rebasing` session, and issue-miner pushes. A blocker closed without merging flags the stacked issue. One branch sits on one branch: two same-repo blockers to stack on wait for one of them to merge.
- **Conflicts** (`rebase.enabled`): when GitHub reports an open PR as conflicting with its base, `watch` rebases it in the issue's worktree. A plain `git rebase origin/<base>` that goes through is pushed right away; real conflicts go to a `pr-rebasing` session that resolves them (keeping both sides' intent), runs the affected checks and does not push. issue-miner then checks the result (rebase finished, nothing uncommitted, no conflict markers, on top of the base) and pushes with `--force-with-lease` on the head it started from, so a push made meanwhile is never overwritten. A conflict only a person can settle ("CANNOT REBASE: …"), a dirty worktree or unpushed local commits flag the issue instead. Each PR head is tried once; `issue-miner rebase <ID>` rebases now. A merge approval given on the old head no longer applies.
- **Concurrency:** at most `maxConcurrent` agent sessions. A stage that finds no free slot waits, and `watch` launches it when one frees up. QA runs and env creation don't take a slot.
- **Where sessions run:** at the top of the issue's repo worktree, so Claude Code loads that repo's `CLAUDE.md`, `.claude/settings.json`, skills and agents. The review stage runs the repo's own review skills (`.claude/skills/*review`) and opening the PR uses its PR skill (`*-pr`) when present.

## E2E QA and adapters

With `qa.enabled`, every PR gets an end-to-end QA run before it is handed to you:

1. **qa-briefing:** a session reads the PR and the issue and writes a brief (the scenarios to verify). It first checks the preconditions the scenarios that matter need (env vars, feature flags, templates, secrets) against the PR branch's deploy config; when one is missing and the QA run cannot provide it, it answers "blocked" with what is needed, and QA stops there, before any env is created or run started (the issue goes to `pr-open` with that reason; the PR stays a draft).
2. **qa-provisioning** (optional): the adapter creates an environment for the branch and waits until it is ready.
3. **qa-running:** the adapter's QA run, detached (it may take an hour). Its output ends with a verdict line and a report.
4. **qa-fixing** on `FAIL`: a session fixes what QA found and pushes, and QA runs again, up to `qa.maxQaRounds`.

QA waits for the PR's own CI first. While its checks run on the PR head, the issue waits in `qa-briefing` (up to `qa.ciWaitMin`, 30 min, then QA goes ahead). When they fail, the issue goes back to `fixing` with the failed checks, their links and the `gh run view … --log-failed` commands as a blocking finding, then through the follow-up review to QA again; after `qa.ciFixRounds` (2) such rounds it waits for you. A QA env deploys the branch, so a test that fails or an app that doesn't boot is cheaper to fix before. A head with no checks waits `qa.ciGraceMin` (3 min) for them to appear, then goes ahead (a repo without CI).

QA never runs twice on the same PR head: once a run gave a real verdict (`PASS`, `FAIL`, `PARTIAL`) on a commit, a later QA on that commit (a retry, a manual `advance … qa-briefing`) goes straight back to `pr-open` with that verdict. Push something, or `issue-miner start <ID> --force`, to test again. `BLOCKED` / `ERROR` runs tested nothing and do run again. `qa.skipUnchanged: false` turns this off.

Where and how QA runs is up to the **QA adapter** (`qa.adapter`):

- **`command`** (default): runs a shell command of yours with the brief and the PR in env vars. Use it to call your own E2E script or a QA agent.

  ```json
  "qa": { "enabled": true, "adapter": "command", "command": "./scripts/e2e.sh" }
  ```

  The command gets `QA_ID`, `QA_ISSUE`, `QA_PR_URL`, `QA_BRANCH`, `QA_BRIEF_FILE` and `QA_BUDGET_USD`, and must print:

  ```
  exit=0  verdict=PASS  artifacts=/path/to/run/dir
  ----- REPORT -----
  - PASS 1. checkout with a coupon
  - FAIL 2. refund flow: 500 on /refunds
  ```

  `verdict` is `PASS`, `FAIL`, `PARTIAL` or `BLOCKED`; a run with no verdict line is an `ERROR`.

- **Your own adapter:** `"adapter": "./path/to/adapter.js"` (relative to `config.json`) or a folder `adapters/<name>/` next to your `config.json`. An adapter can pick a target per PR (a preview deploy, a local stack, staging), create and delete per-branch environments, write its own briefing prompts and add follow-ups such as opening a PR with new specs. See [docs/qa-adapters.md](docs/qa-adapters.md) for the contract.

If the QA run prints `QA run <run-id> started` and its agent's Claude stream-json log is at `$ISSUE_MINER_QA_RUNS_DIR/<run-id>/events.jsonl` (default `~/.claude/qa-runs`), each Playwright result shows up live in `watch`, `logs` and the TUI (`QA ✓ 1a. …`, `QA ✘→✓ 2b. …`).

## After the merge: releases

With `release.enabled`, a merged PR is followed through its deploys instead of stopping at `merged`. issue-miner never merges for this (that stays with you or `merge.*`): it waits, watches and reports.

```
merged ─▶ release-waiting ──(deploy job green)──▶ release-monitoring ──ok──▶ next stage … ─▶ released
              │ staging: from the merge commit          │ checks at +0, +30 min      (Linear → Done)
              │ production: the first release tag        │
              │   containing the merge commit            └─ regression ─▶ release-failed (needs you)
              └─ deploy job failed ─────────────────────────────────────▶ release-failed
release-failed ── F (TUI) / `release-fix <ID>` ─▶ release-fixing ─▶ release-failed + draft revert/fix PR
```

- **Stages** (`release.stages`, default `staging` then `production`): `trigger: "merge"` looks for the deploy from the merge commit onwards (a later commit on the base branch counts when its deploy also ships the change, e.g. one cancelled for a newer push); `trigger: "release"` first waits for a published GitHub release whose tag contains the merge commit (release-please: merging its release PR), then for the deploy of that tag's commit. A deploy is a GitHub Actions job whose name matches `deployJob` (a regex, default `deploy-<stage>`) and that was not skipped, in any workflow run on that commit (`workflows` narrows it).
- **Monitoring:** once the deploy is green, a short session per entry of `release.checksAt` (minutes after the deploy finished, default `[0, 30]`) checks rollout, migrations, logs and error tracking, following `release.monitorSkill` (default `monitor-release`, the stage's `notes` say where that stage's environment is). It writes `ok`, `regression` or `inconclusive`; it never rolls back or changes anything. These sessions don't take a concurrency slot (`release.usesSlot`). Set their model with `stageModels["release-monitoring"]`.
- **Regressions** stop the issue at `release-failed` with a "needs you" flag and a notification. `b` ("back out") in the TUI (or `issue-miner release-fix <ID>`) starts a session that drafts a revert of the merge commit, or a small forward fix with a test, on `fix/<id>-release` in a fresh worktree, and opens it as a **draft** PR. You review and merge it.
- **Linear:** map `released` in `linearSync.stateMap` (e.g. to `Done`); moving from a "done" state such as `To Release` to a completed one is allowed.
- `watch` polls GitHub for issues in `release-waiting` every tick (at most every 2 minutes per issue); `issue-miner release-poll [ID]` checks now. No deploy after `deployTimeoutMin` (default 120) flags it and keeps watching.

## Seeing what's happening

- **`issue-miner watch`** streams `state/events.jsonl`, the activity feed every process appends to (state changes, launches, worktrees, Linear-sync errors, QA verdicts, ⚠ attention), plus one status line per running session every `--status-every` seconds:
  ```
  14:21:07 ENG-1058  → coding → reviewing
  14:21:07 ENG-1058  ▶ reviewing session started (claude, pid 81234)
  ── running · 14:21:30 ──
    ENG-1059   coding         9m02s   56 tools · idle 4s  $ pnpm exec eslint src/…
    ENG-1058   reviewing        23s    3 tools · idle 2s  Read api/scripts/strict-ratchet.ts
  ```
- **`issue-miner logs`** (no ID) shows the same feed **read-only**: it never polls, launches or advances anything, so it is safe next to a background `watch`. `--since 1h`, `--id ENG-1058,job-review`, `--status-every 0`.
- **`issue-miner logs <ID> -f`** shows the session itself: messages, tool calls, failures and the final result with cost.
- **Claude usage:** `watch`'s status lines, `status` and the TUI header show your plan's 5-hour and 7-day usage with the time to each reset (`5h 23% ↻3h16 · 7d 67% ↻2d20h`), yellow from 70% and red from 90%; near a limit, `watch` holds new sessions until the reset (see `usageGate`). The numbers come from the `rate_limit_event`s of issue-miner's own headless sessions, or from [claude-statusbar](https://github.com/leeguooooo/claude-code-usage-bar)'s cache when that is fresher (e.g. you are working in an interactive session and nothing of issue-miner runs).
- **What a task cost:** `issue-miner cost` lists every issue and job by what its sessions cost (Claude Code's `total_cost_usd`: the API price of the tokens used, an estimate on a subscription plan), QA runs and report sessions included; `cost <ID>` breaks one down per stage (`--sessions`: per session). The same totals show in `lifecycle`, `status`, job results and the TUI (`+` = sessions still running).
- **`issue-miner status`**: a one-shot snapshot.
- **`issue-miner tui`** (or `issue-miner-tui`): Queue / Active / Lifecycle / Jobs tabs grouped by Linear project, a timeline of sessions over the last hours, the selected issue's latest log lines, and keys for the common actions (launch, advance, pause, approve, review/QA jobs, reconcile). `?` opens a panel with every key that works on the current tab; uppercase keys (`X` abort, `D` drop, `R` reconcile) always ask before running.
- **`issue-miner up`**: the town and the `watch` loop in one process, the way to run issue-miner as a service (a container, a launchd or systemd unit). The town flags (`--port`, `--hours`, `--host`, `--public-host`) go to the town, the others to `watch`. The town answers only on `127.0.0.1`/`localhost` unless given `--host 0.0.0.0` and the name it is served under (`--public-host`, or `ISSUE_MINER_TOWN_PUBLIC_HOSTS`): do that only behind a proxy that authenticates (e.g. Cloudflare Access), since the town's buttons run issue-miner commands.
- **`issue-miner town`**: the same lifecycle as an isometric office in the browser. Rooms are stages (triage, dev floor, review, QA lab, PR mailroom, release pad), issues are parcels the agents carry between them and work on at the desks, your office holds whatever waits on you, and the lounge shows which agents are free. The release pad and a Releases panel follow each live release: its stages and every PR shipped in it (from the GitHub release notes), issue-miner's own highlighted. Hover anything for a hint and click it for a card with links (PR, issue, latest log) and actions: start or retry the stage, pause, resume, approve the plan, re-run QA. Zoom and follow an issue, or drag the timeline to replay the last hours. To unblock an issue, open its Steer box: write a note for its agents (`issue-miner steer` from a shell), then re-run the stage or move the issue to another one, or dismiss what it waited on. Above the office, a strip shows what needs you, sessions working, issues in flight, merged and spent today, and the plan usage (5h and 7d bars against the launch limits); a billboard in the office shows the usage too, and when the limit is hit it counts down the break while the free agents play in the lounge.
- **`issue-miner summary`**: PRs opened and merged, issues worked on (stages, Linear moves, QA verdict, cost), what needs you, total spend. Printed and saved when `watch` stops.

## One-off PR jobs

Any PR can get a review or a QA run without a Linear issue, e.g. a PR another agent session just opened. Jobs never write to Linear.

```bash
issue-miner review api#812                         # headless review, findings stay local
issue-miner review acme/api#812 --comment          # …and post them on the PR (never approves)
issue-miner qa https://github.com/acme/api/pull/812 --note "the refund flow"
issue-miner qa acme/api#812 --comment              # …and post the result on the PR
issue-miner qa-comment job-qa-api-812-mx4droxy     # post a finished QA job's result afterwards
issue-miner jobs                                    # recent jobs; `jobs <job-id>` prints a result
issue-miner logs <job-id> -f                        # follow it, exits when the job ends
```

`repo#N` needs `githubOwner` in `config.json`. To get the result back to the session that asked, use `--wait` (blocks, prints the result, exits 1 if the job failed; run it as a background command) or `--reply-to <session>` (sends it with Claude Code cross-session messaging).

## Commands

| Command | What it does |
|---------|-------------|
| `poll` | Fetch new assigned issues, route, enqueue, notify. Idempotent. |
| `watch` | Foreground loop and live feed: polls Linear, launches queued issues, resumes stages waiting for a slot, polls GitHub for merges and requested changes. Ctrl+C stops it; agent sessions keep running. `--interval=180` `--status-every=30` `--no-spawn` `--no-notify`. `--only ENG-123[,ENG-124]` drives just those issues and exits once each is finished or waiting on you (`--until-merged` keeps going). `--until handoff|merged|<state>` (with `--only`) stops there with machine-readable `RESULT <ID> <kind> state=… pr=… qa=…` lines and an exit code per outcome: `0` finished, `10` PR ready for you, `11` needs you, `12` closed / canceled, `130` Ctrl+C (the most urgent issue wins). `--help` on any command prints help instead of running it. `--label` / `--project` limit it to matching issues; `--include-backlog` also takes Backlog ones. |
| `wait <ID…>` | Block until the issues hand over to you (`--until handoff`, default), are finished (`--until merged`) or reach a state, launching nothing: for issues already in flight, from a script or a background shell. `--interval 15`, `--timeout 2h` (exit `124`). Same `RESULT` lines and exit codes as `watch --until`. |
| `status` (`active`) | Running sessions, QA runs, issues in flight, queue, recent activity. |
| `logs [<ID>]` | Live feed (no ID) or an issue's sessions: `-f` follow, `--all` every stage, `--qa` the QA env creation and run logs, the QA agent's live session and the tests so far (`--qa -f` follows them until the QA is over). |
| `summary` | What happened since the last `watch` start, or `--since 3h \| 2d \| <date>`. |
| `tui` | Interactive dashboard. |
| `town` | Issue Miner Town: the lifecycle as an isometric office in the browser, on `http://127.0.0.1:4477/`. Issues are parcels that agents carry to the room for their stage and work on there; issues that need you wait in your office, and the release pad lists each live release with all its PRs. Live from the event feed, with the last 12 h to replay (`--hours N`); `--port N`, `--open`. Serves only on localhost; its action buttons run `issue-miner` commands and accept requests only from the page it served. |
| `list` / `lifecycle [state]` | The queue in launch order, each issue with why it waits (blocked by which issues and their state, no free slot, paused project, busy project, usage gate) / every tracked issue with its state and cost. The TUI's Queue tab shows the same. |
| `cost [ID…]` | What issues and jobs cost, most expensive first; with IDs, per stage (`--sessions`: per session). |
| `stats [--since 7d] [--repo <dir>] [--json]` | Sessions, cost and time per stage, and reviews per coded issue, across all issues: where the money and the time go. |
| `start [ID]` | Launch the next queued issue, a specific one, or re-run the current stage. Issues of a **paused** Linear project wait; `--force` starts one anyway. |
| `triage <ID>` | Re-check whether an issue still needs work. |
| `approve <ID>` | Approve a plan (`awaiting-approval → coding`). |
| `advance <ID> <state>` | Move an issue to a state by hand (synced to Linear). |
| `set-pr <ID> <url>` | Attach a PR to an issue. |
| `pause [ID]` / `resume <ID>` / `abort <ID>` | Stop auto-advancing / continue / stop and free the slot. |
| `done <ID> \| --all` | Free a concurrency slot. |
| `requeue <ID>` | Put an issue that is not running and has no PR back in the queue, fresh from Linear (drops its issue-miner state and worktree); a blocked one waits for its blockers. |
| `skip <ID>` / `reset --yes` | Drop an issue from the queue / forget every in-flight issue (queue, seen, active state and lifecycle entries not merged or closed; without `--yes` it lists what it would drop, and backs `lifecycle.json` up first). |
| `route` | Interactively label unrouted issues and push the label to Linear. |
| `route <ID> <dir>` | `<dir>` is relative to the workspace root (`booking`), may start with the root's own name (`jungle/booking`), or be absolute or relative to the current dir; it must be inside the root. Put a tracked issue in another project by hand (its worktree is dropped; it needs no PR yet) and pin it there: a later refresh from Linear (`start`, `triage`) no longer re-routes it by label. `route <ID> --unpin` follows the labels again. |
| `debug` | Print Linear workflow states, assigned issues and routing decisions. |
| `reconcile [ID…]` | Catch up with GitHub and Linear: merged / closed PRs, issues Done or Canceled. |
| `errors [--since 7d] [--all] [--json]` · `errors ack <kind…>` | Errors by kind, newest first: failed stages and jobs, failed town actions, CLI errors and crashes, errors in the town page. `ack` hides a fixed kind until it happens again. |
| `supervise [ID…] [--dry-run]` | Stages whose process died without its follow-up (reboot, killed wrapper): the exit is replayed from the session log, a session killed mid-way is relaunched once and then handed to you, a QA run / env creation whose callback never ran gets it replayed, a QA run silent for `qa.stallMin` (default 60) minutes is flagged. Runs every `watch` tick and in `reconcile`. |
| `rebase <ID>` | Rebase an open PR on its base branch now (see Conflicts above). |
| `release-check <ID…>` | Run a release check of the issue's deploy now, whatever the schedule says: it looks for the deploy first if needed (none yet: refused), and re-checks the last stage of a released issue (e.g. one whose checks were skipped). A check asked by hand past the checks window, or after the release, settles the stage alone. The town's release pad has a Check now button for it. |
| `release-poll [ID…]` / `release-fix <ID>` | [Releases](#after-the-merge-releases): check deploys and release tags now / draft a revert or fix PR for a regression. Also starts monitoring checks held by the usage gate while their deploy is inside the checks window, and skips them once it is past. The TUI runs it every 5 minutes in the background. |
| `review <pr>` / `qa <pr>` / `jobs [id]` | [One-off PR jobs](#one-off-pr-jobs). |
| `on-exit` / `qa-done` / `qa-provisioned` | Internal callbacks of detached sessions and QA runs. |

`issue-miner help` prints every command and flag.

## Configuration

`config.json` (start from [`config.example.json`](config.example.json); `ISSUE_MINER_CONFIG` points elsewhere):

| Field | Meaning |
|-------|---------|
| `workspaceRoot` | The folder (a monorepo or a directory of repos) issues are routed into. Default for a clone: its parent folder; required otherwise. Its `.env` is read for `LINEAR_API_KEY` and `ISSUE_MINER_*` only. |
| `githubOwner` | Optional default GitHub org or user: `repo#N` means `<githubOwner>/repo#N`, and triage scopes its PR search to it. |
| `teamKey` | Linear team key filter. `null` = all teams. |
| `labelMap` | `{ "<linear-label>": "<dir relative to workspaceRoot>" }`. First match wins; `"."` is the workspace root. |
| `fallbackDir` | Used when no label matches. `null` = skip the issue. |
| `allowedStateTypes` / `excludedStateNames` | Which Linear states are picked up (default `["unstarted"]`, i.e. Todo). |
| `maxConcurrent` | Max simultaneous agent sessions (default `1`). |
| `fairSlots` | When every slot is busy and an issue finishes a stage, the freed slot goes to the issue that has waited longest for one, and the finishing issue waits behind it (default `true`). `false`: an in-flight issue keeps its slot from stage to stage. |
| `review.final` | Before the PR goes to you, a fresh session runs the repo's review skill on the PR as it is (QA fixes included), with one pushed fix round and a follow-up check; the draft is marked ready after it (default `true`). |
| `review.skills` | Review skills to run per repo, e.g. `{ "my": ["wr-review"] }`. Default: the repo's orchestrator review skill alone (it runs `.claude/agents` reviewers), else every `*-review` skill. A review that did not call them runs once more. |
| `qa.lowValueSkip` | The QA briefing may judge E2E QA not worth it when the PR's own tests exercise the changed behaviour, no UI changes, and nothing only a running system shows changes (cross-service calls, queues, third-party integrations, payment / auth flows across apps, migrations on existing data); an API / GraphQL contract change covered by the repo's API e2e tests is fine. It is told what the diff touches (code, tests, docs, UI files) and what QA found on the repo before. It then skips QA, handing an integration risk to the release checks (default `true`). Linear labels `qa:required` / `qa:skip` override it. |
| `qa.uiPaths` | Globs of UI code per repo (`{ "web-repo": ["web/**", "admin/**"], "*": [...] }`): the QA briefing is told which UI files the diff touches. Default `{}` (unknown). |
| `qa.skipTestsOnly` | A PR that changes only tests and docs skips QA without a briefing session (default `true`). |
| `maxFixRounds` | Review ↔ fix rounds before opening the PR anyway (default `2`). |
| `checks` | Deterministic checks before any LLM review: after a coding or fixing session, issue-miner runs `commands[<repo dir>]` (else `commands["*"]`) in the worktree, in order, stopping at the first failure (`timeoutSec` each, default `900`). A failure goes back to a fixing session with the output (as blocking findings; it uses a fix round) and no review runs on a red tree; a pass tells the reviewer the checks already passed on that commit, so it does not run them again. `enabled` default `true`; no commands = no gate. `install` (default `"auto"`): before the commands, install the worktree's dependencies from its lockfile (pnpm/yarn/npm/bun, frozen), since the coding agent may have installed only the package it worked on; `false` to skip, a command, or `{ "<repo dir>": cmd, "*": cmd }`. E.g. `{ "commands": { "api": ["pnpm -r --filter \"...[origin/main]\" typecheck", "pnpm -r --filter \"...[origin/main]\" lint"] } }`. |
| `review` | `generatedPaths` (globs of generated files, default `[]`), `botAuthors` (name/email substrings whose commits make a file bot-owned, default `[]`; `[bot]` always counts), `fixNits` (the fixer also fixes cheap nits, default `true`). |
| `terminalApp` | `headless` (unattended, logs in `state/logs/`) · `iterm` · `terminal` · `inline`. |
| `defaultAgent` / `agents` | Agent CLI profiles `{ bin, args, headlessArgs, promptMode, promptFlag? }`. `headlessArgs` apply in `headless` mode only. `${PKG_ROOT}` expands to this checkout. |
| `stageAgents` | Run a stage on another profile, e.g. `{ "reviewing": "codex" }`. |
| `paperclip.*` | Run stages as tasks for [Paperclip](https://github.com/paperclipai/paperclip) agents in their sandboxes. A profile `{ "backend": "paperclip", "agentId": "<agent uuid>" }` in `agents`, mapped in `stageAgents` (e.g. `coding`/`fixing` → an engineer agent, `reviewing` → another agent). Settings: `url`, `companyId`, `projects` (`{ "owner/repo": "<project uuid>" }`), `issues` (optional allowlist: only these issues use Paperclip profiles; the rest stay local), `pollSec` (default `20`), `timeoutMin` (default `240`; loop mode uses `loop.timeoutMin`), `setup` (shell commands the agent runs first in its sandbox, e.g. a toolchain bootstrap), `skill` (default `false`: the rules every task shares — setup, branch, documents, finishing, executor and reviewer roles — are inline in each task's description; `true` puts them into an `issue-miner-task` skill that issue-miner creates, keeps up to date and attaches to the agents, so the description carries only its stage's instructions. Some Paperclip sandboxes attach the skill but never load it: when a run reports "Unknown skill", issue-miner goes back to inline rules until the skill text changes). Needs `ISSUE_MINER_PAPERCLIP_API_KEY` (a board API key) in the `.env`. Per stage: the branch is pushed, a task is created on the project and assigned to the agent; state files the prompt names (triage verdict, plan, review…) become task documents; when the task is done the documents and the branch come back and `on-exit` runs as usual. Blocked, cancelled or timed out = needs you. Log: `state/logs/<ID>-*.log`. |
| `paperclip.loop` | One Paperclip task per issue instead of one per stage, with Paperclip's own review loop: `{ "reviewer": "<profile or agent id>", "maxRounds": 4, "watchdog": { "agent": "<profile or agent id>", "afterMin": 20 } (optional) }`. A coding-kind stage (coding, fixing, qa-fixing, final-fixing…) on Paperclip carries a review policy: when the executor marks the task done, Paperclip hands it to the reviewer, who approves or requests changes (back to the executor), until approved. There is no approval step for you on Paperclip: you review the PR issue-miner opens after the loop. Each round's comment links the branch's changes. issue-miner then skips its own review of that approved head (the reviewer's findings come back as the review file) and goes on to the PR and QA. Later fix rounds reopen the same task. More than `maxRounds` change requests stop the loop (needs you). The watchdog is attached only after `afterMin` without progress and removed once work moves (attached for the whole loop it would wake on every hand-off). `issue-miner paperclip-reattach <ID> [--max-rounds N]` gives a running Paperclip stage a new waiter on this checkout's code without touching its task, and `--max-rounds` raises that issue's review-round limit (kept in `state/paperclip/<ID>.task.json`, read on every poll). A task Paperclip blocks by itself (its runs cannot start, e.g. `setup_failed`) goes back to todo and the agent is woken, up to `loop.blockedRetries` (default 2) times; a block the agent decided (it commented this round) ends the round, and the stage log says why. A hand-off to an agent with no queued or running run gets a wake after `loop.wakeAfterMin` (default `0.5`), once per hand-off; a round waiting on a person in Paperclip raises an attention line at once (task link, latest comment). The reviewer is told never to hand the task to a person (a "Needs a person" heading instead). Gateway and network errors from Paperclip are retried for up to 5 min before a poll or stage fails. A later round on a task left blocked reopens it (its comment says why it stopped and that the description holds the new context); a cancelled task is replaced by a new one. `loop.timeoutMin` (default `480`, counted from the waiter's start) bounds the wait on a round; if it runs out while the task is still live, the attention line says so, and `issue-miner start <ID>` (in any mode, for the same stage while its task is todo/in progress/in review) waits on that round again instead of starting another. Before a round the branch is fetched: pushed when ahead, fast-forwarded when behind, and the stage stops when it diverged (never a force-push). State: `state/paperclip/<ID>.task.json`. |
| `stageModels` | `--model` per stage for Claude profiles, e.g. `{ "reviewing": "opus", "re-reviewing": "opus", "opening-pr": "sonnet" }`. `re-reviewing` is the follow-up review after a fix round (falls back to `reviewing`). Unset stages use the CLI's default. Reviews are usually the biggest spend: `issue-miner cost <ID>` shows it per stage. |
| `triage.enabled` / `.autoClose` | Triage every issue first (default on); `autoClose` moves a verified already-done issue to Done. |
| `resumeStarted.*` | Pick up unfinished work: issues In Progress / In Review that issue-miner does not track and nobody touched for `idleHours` go through triage, which continues the existing branch or PR. |
| `planGate.enabled` / `.approvalLabel` | Plan and approval before coding (default off). |
| `merge.*` | Merge a PR once one of `approvers` (GitHub logins) gave the OK on its current head: the TUI, a `/approved` comment, the `agent:merge` label or an approving review. `/hold` withdraws it. Also requires green checks, mergeable, no changes requested. Off by default. |
| `usageGate.enabled` / `.fiveHour` / `.sevenDay` | On by default (`90` / `95`). While the Claude plan's 5-hour or 7-day window is at or above its threshold (or Claude reports it rejected), `watch` starts no new session: queued issues stay queued, the next stage of a running issue waits (`awaitingSlot`), changes-requested fixes and PR reviews wait for the next tick. Running sessions finish. Launches resume by themselves after the window resets; the feed and a notification say when it pauses and resumes. A manual `start` asks first. With no usage data there is no gate. |
| `skipLabels` | Labels never auto-queued (default `["agent:skip"]`). Parent issues are skipped too. |
| `blockers.doneStateNames` | Linear states in which a blocking issue stops blocking, besides Done / Canceled. |
| `qa.enabled` / `.adapter` | E2E QA after the PR is opened, and its [adapter](#e2e-qa-and-adapters) (default `command`). |
| `qa.maxQaRounds` | QA fail → fix → re-run rounds before handing over (default `1`). |
| `qa.budgetUsd` | Budget passed to the QA run (default `20`). |
| `qa.draftUntilPass` | On by default: with QA on, the PR is opened as a draft and marked ready for review (`gh pr ready`) only once E2E QA passes, or when QA has nothing to test. Any other outcome leaves it a draft and flags it for you. |
| `qa.waitForCi` | On by default: QA waits for the PR's CI and a red CI goes back to a fix round (above). `qa.ciWaitMin` (30), `qa.ciGraceMin` (3), `qa.ciFixRounds` (2); `qa.ciIgnore`: check-name regexes never waited for or fixed (e.g. `["^release"]`). |
| `qa.skipUnchanged` | On by default: no QA run on a PR head that already got a `PASS` / `FAIL` / `PARTIAL` (`start <ID> --force` overrides). |
| `qa.report.enabled` | Post the QA result as a PR comment (off by default; only real verdicts are posted). |
| `qa.provisionEnv` / `qa.maxEnvs` / `qa.reclaimIdleEnvs` | For adapters that create envs: allow it, and cap how many live at once (default `2`). Envs are deleted when the PR merges or closes, and right away when their creation fails (a half-built env is useless). At the cap, `reclaimIdleEnvs` (on by default) deletes the env of an issue whose QA already finished and waits on a person, oldest first, to make room; envs of issues in QA and of one-off jobs are never reclaimed. |
| `qa.*` | Any other key is the adapter's own option, e.g. `qa.command`. |
| `stacking.enabled` | Start blocked issues on top of a blocker's open, QA-checked PR (off by default); see Stacked work above. |
| `rebase.enabled` / `.pushNoVerify` | Rebase open PRs that conflict with their base branch (off by default); push the rebase with `--no-verify`, skipping the repo's pre-push hook (off by default: a failing hook flags the issue with the hook's error). |
| `release.enabled` / `.repos` | [Follow merged PRs through their deploys](#after-the-merge-releases) (off by default); `repos` limits it to some `owner/repo`s. |
| `release.stages` | `[{ name, trigger: "merge" \| "release", deployJob, workflows?, tagPattern?, notes?, deployTimeoutMin? }]`, default staging on merge + production on release. |
| `release.checksAt` / `.monitorSkill` / `.usesSlot` | Monitoring checks, in minutes after the deploy (default `[0, 30]`); the skill they follow (default `monitor-release`); whether they take a concurrency slot (default no). |
| `worktrees.enabled` | One git worktree per issue under `state/worktrees/` (recommended). |
| `linearSync.enabled` / `.statusComment` / `.stateMap` | Move Linear states with the lifecycle; optional status comment edited in place. |
| `cleanup` | Finished issues (merged, released, closed, done, aborted): `enabled` (default `true`) removes their worktrees and release-fix worktrees (uncommitted changes stashed first, `git stash list` shows `issue-miner <ID> leftovers`), the QA adapter's local envs and the QA envs issue-miner created; `branches` (default `true`) deletes the local branch once its PR is merged and nothing on it is missing from the PR or the default branch (closed / aborted issues keep theirs). Runs on merge, in `reconcile` (TUI `R`) and every `intervalMin` (default `60`) in an unscoped `watch`; `issue-miner cleanup [ID…] [--dry-run]` by hand. Remote branches are left to GitHub's "delete head branches". |
| `hooks.onExit` / `hooks.onMerged` | Scripts run after each stage exit / on merge (`<ID>` argument, `ISSUE_MINER_ISSUE` env). |
| `jobs.replyBin` / `.replyModel` | The headless CLI that delivers `--reply-to` results. |
| `prReview.*` | Review any new or updated PR in the listed repos from `watch`, outside the issue lifecycle. |

Env overrides: `ISSUE_MINER_CONFIG`, `ISSUE_MINER_STATE_DIR`, `ISSUE_MINER_WORKSPACE_ROOT`, `ISSUE_MINER_GITHUB_OWNER`, `ISSUE_MINER_TERMINAL`, `ISSUE_MINER_AGENT`, `ISSUE_MINER_CLAUDE_BIN`, `ISSUE_MINER_NO_NOTIFY`, `ISSUE_MINER_HYPERLINKS=0`.

## Safety and guardrails

issue-miner runs coding agents **unattended, with write access to your repositories**. In the example config, headless Claude sessions run with `--permission-mode auto`. Read [SECURITY.md](SECURITY.md) before you turn it loose, and start with a small `maxConcurrent`, the plan gate on, and `merge.enabled` off.

- [`agent-settings.json`](agent-settings.json) is passed with `--settings` to every headless Claude session. Its deny rules (they win over your allow rules) block merging and approving PRs, force-pushes and pushes to `main`/`master`, `gh release`, Kubernetes and Helm writes, Cloud SQL admin and the Stripe CLI. Extend it for your own production tooling.
- Spend is capped per session by `--max-budget-usd` in `headlessArgs`, and per QA run by `qa.budgetUsd`.
- From `<workspaceRoot>/.env` only `LINEAR_API_KEY` and `ISSUE_MINER_*` are read, so other secrets there (e.g. a `GITHUB_TOKEN` for builds) never reach agent sessions.
- Jobs never write to Linear; a failed stage never auto-advances; issue-miner never deletes an environment it did not create.
- A supervisor (every `watch` tick and `reconcile`) catches stages whose process died without moving the issue on: it replays the stage's follow-up once from the session's result, or relaunches it once, then hands it to you. A follow-up that already ran is never replayed, and one still running after `onExitMaxMin` (default 30, e.g. a QA start waiting on an env) is handed to you; an agent session running past `stageMaxMin` (default 60) is flagged.
- An opening-pr session that leaves no PR: when its branch is not on origin, issue-miner pushes it itself. If the push fails (typically a pre-push hook), you get the hook's output in `state/logs/<ID>-push-….log` and the issue waits for you; if it works, the session gets one more try.

## State files

Runtime state lives in `state/` in your home folder (gitignored in a clone): `queue.json`, `seen.json`, `lifecycle.json` (per-issue state machine), `active/` (concurrency lockfiles), `reviews/`, `plans/`, `qa/` (briefs, results, QA logs), `worktrees/`, `logs/` (session output, stream-json), `jobs/`, `summaries/` and `events.jsonl` (the activity feed).

## Development

```bash
pnpm install
pnpm build     # compile lib/, tui/, adapters/command/ into dist/ (bin/ runs dist/)
pnpm typecheck # tsc on the .ts files
pnpm test      # build, then offline e2e + unit tests: fake agent / gh / QA run against temp git repos
pnpm dev       # rebuild dist/ on every change
```

The e2e tests never talk to Linear or GitHub. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Limitations

- **Linear only, for now.** The tracker is Linear (personal API key, polling, no webhooks).
- **Host-side tool.** It drives your local `claude` (or another CLI) install, with your CLI auth, MCP servers, skills and hooks.
- **PR detection** uses `gh pr list --search <ID>`; the opening-pr prompt puts `Fixes <ID>` in the body.
- **Env redeploys.** After a QA fix is pushed, whether the test environment picks up the new commit depends on the adapter and your CI.

## License

[MIT](LICENSE) © Andrea Ascari
