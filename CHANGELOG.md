# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org) (0.x: minor versions may break).

## [Unreleased]

- Issue Miner Town layout: the office and what happened under it (releases, the feed, stage numbers, agents in two balanced columns) on the left; on the right one sticky panel that scrolls on its own, with what needs you, the selected issue (details and Steer) next to the map you click, and the issue list. Ended issues and shipped releases fold away (with counts), help text folds under "How to read the town" / "About releases", the page goes up to 1600 px wide, and on a phone the order is needs you, the office, the selected issue. Release stage marks are plain symbols (◉ being checked, ○ waiting) instead of emoji.
- Issue Miner Town: when an issue moves on to its next stage with the same agent, that agent goes on with it (it carries the card over and sits down) instead of walking back to the lounge while a second copy of it comes out to take the issue. A different agent taking over still walks in from the lounge.
- `issue-miner route <ID> <dir>` takes the dir as you type it: relative to the workspace root, starting with the root's own name, absolute, or relative to the current dir (it must be inside the root). Before, `jungle/booking` with the root `jungle` looked for `jungle/jungle/booking`.
- A Linear refresh never re-routes an issue that has a PR by its labels (that dropped its worktree and orphaned the PR); the event log says once that its labels point elsewhere.
- `issue-miner route <ID> <dir>`: put a tracked issue in another project by hand (its worktree is dropped; refused once it has a PR) and pin it there. A later refresh from Linear (`start`, `triage`) no longer re-routes it by label; the event log says once that its labels point elsewhere. `route <ID> --unpin` follows the labels again. `route` with no argument is the interactive labelling as before.
- Paperclip: a task a person handed back to an agent no longer shows as "waiting on you". Paperclip can keep the person as the stage's participant after the reassignment; the loop now treats a task assigned to an agent (and to no person) as held by that agent.
- Issue Miner Town release pad: stages come from GitHub Actions too, not only from what issue-miner followed. A stage counts as deployed once a successful run of its `deployJob` on the base branch contains the release (its tag for a release-triggered stage, the newest merge for a merge-triggered one). A stage GitHub saw deploy but issue-miner has not checked shows as "deployed, not checked" (↑, with the time and a link to the job). A release whose check is overdue by more than 10 min (or whose tag/deploy has not been looked at for 20 min) is flagged "not watched", because no watch follows its issues. A Poll now button runs `issue-miner release-poll` for them (new town action `release-poll`). `/api/releases` answers with its last result while it refreshes from GitHub; completed runs' jobs and commit comparisons are cached for good.
- Issue Miner Town: the release pad follows releases. A new Releases panel (and the pad's room card) lists each live release: its tag and repo (or the pending release-please PR for one not cut yet), its stages (`release.stages`) as done, deploying, watching, waiting or failed, and every PR shipped in it, read from the GitHub release notes, with issue-miner's own PRs highlighted and linked to their issue. A board on the pad's wall shows the same as lights. Data from a new `/api/releases` (`gh`, cached 5 min); when GitHub cannot be reached it still lists issue-miner's own PRs. Merges older than a day without release tracking no longer show there.
- Issue Miner Town: issues are parcels now, not people. Agents carry them from room to room (the agent that last worked the issue, or the one whose session starts) and work on them at a desk; a parcel waiting for something sits on its desk or on the floor of its room, and keeps its desk while it stays in the room.
- Paperclip loop: the head an approved round records is the branch's pushed head on origin, not the working dir's HEAD (which a workspace restore can leave on another branch, e.g. main). The final review is skipped only when that head is the PR's head (`headRefOid`), else it runs here. A round whose working dir is gone no longer fails: its branch is on origin.
- A coding session that changes nothing (no commit on the branch, nothing uncommitted) no longer goes on to review, opening the PR and moving the Linear issue to In Review: the issue goes on hold with the agent's last message as what needs you (usually why it is blocked or already done).
- An issue whose worktree is recorded but gone (removed by cleanup while on hold, or a moved checkout) gets it made again from its branch when a stage starts, instead of the session running in the project's own checkout.
- Steering: `issue-miner steer <ID> "<note>" [--then save|rerun|<state>]` gives the issue's agents a note. Every later session of that issue, at any stage and on Paperclip too, gets the notes in its prompt right after the issue. The newest note wins over the issue text, the plan, reviews and earlier notes, and a PR fix round applies it even when the PR has no new comments. `--then rerun` runs the current stage again now; `--then <state>` moves the issue there (and starts it when an agent runs that stage). `steer <ID>` lists the notes, stored in `state/steer/<ID>.jsonl`. `issue-miner dismiss <ID>` clears a "needs you" line you handled.
- Issue Miner Town: a Steer box for the selected issue. Write a note, then save it, re-run the stage or move the issue to a stage (with a suggestion: pr-fixing for an open PR, planning for a plan waiting on you). It also offers Move to any stage without a note, Dismiss, and your earlier notes. "Steer…" buttons on the issue card and in the Needs you list open it. While a session runs, the note waits for the next session. The By stage table hides stages with no sessions.
- Town dashboard: a strip of numbers over the office (what needs you, sessions working of the max, issues in flight and PRs open, merged and released today with the 7-day total, spend today and over 7 days from the local session logs) and the plan usage as 5h and 7d bars against the launch limits, with their reset countdowns. A "Needs you" list opens the issue's card; a "By stage" table (today or 7 days) shows sessions, spend and median time per stage. Data from a new `/api/summary`. In the office, a billboard on the Dev floor shows the same usage bars; when the limit holds new launches it turns into a big break countdown and the free agents play ping-pong, the arcade or chill on the sofa until it resets. Global notes (such as the usage hold) no longer walk around as an issue.
- Release tracking skips a stage when the repo has no workflow that deploys (no job matching the stage's `deployJob`, nothing mentioning a deploy, no reusable workflow from another repo): a test suite or docs repo is released right after the merge instead of waiting and raising "no finished deploy after N min". When the workflows cannot be read it keeps waiting as before.
- Commit messages and PR titles are checked by commitlint (Conventional Commits): a husky `commit-msg` hook locally, a `commitlint` job in CI. CI tests run on Ubuntu only.
- `issue-miner town`: the lifecycle as an isometric office in the browser (localhost only). Issues walk to the room for their stage, agents come from the lounge to work with them, issues that need you wait in your office. Live from `state/events.jsonl`, with the last `--hours` (12) to replay; `--port` (4477), `--open`. Click an issue, agent or room for a card: links to the PR and the issue, the latest log, and actions (start or retry the stage, pause, resume, approve the plan, re-run QA; the last two ask to confirm). Actions run the matching `issue-miner` command and are accepted only from the page the server served (per-run token, Origin and Host checks). Fonts are bundled, so the page needs no network. Issues waiting on a release stay on the release pad (their deploy notes show as a `!`, not a trip to your office), with the stage, phase and since-when on their card, and a Mark released button (`advance <ID> released`).
- Paperclip: a hand-off inside the review loop (engineer, reviewer, a person) is logged as an event, and the town moves the agent at the desk.

- Paperclip loop: a hand-off whose wake Paperclip parked (the handing-off run cancelled by the reassignment) is caught sooner: the new agent participant is woken `loop.wakeAfterMin` (now 0.5, was 3) after the hand-off if it has no queued or running run, once per hand-off.
- Paperclip loop: a round whose participant is a person (a reviewer handed the task to a human) raises an attention line at once ("WER-NN is waiting on you in Paperclip: <link> - <latest comment>") and clears it when the task moves on; that wait does not attach the no-progress watchdog.
- Paperclip: gateway errors (502/503/504/530) and network errors from the Paperclip API are retried with backoff (5 s doubling to 60 s, up to 5 min) before a poll or stage fails, with one log line when the outage starts and one when it ends. Other errors (4xx) still fail at once.
- Paperclip loop: the reviewer's rules say never to reassign the task to a person during review: items for a person go under a "Needs a person" heading, and the verdict is always request changes or approve.

- Paperclip: before a round the branch is fetched first and compared with origin. Ahead: pushed (a fast-forward). Behind: fast-forwarded. Diverged: the stage stops with an attention line saying how to reconcile (never a force-push). A failed fetch stops it too (a stale origin ref is how a push raced the agent), and push errors show git's real reason, not its last `hint:` line.
- Paperclip loop: a task left blocked is reopened for the new round with a comment that says why it stopped and that the description holds the new context (the Linear issue as it is now). If Paperclip keeps it blocked, issue-miner tries once more with resume intent, then stops with an attention line (also for tasks blocked by other Paperclip tasks). A cancelled task is replaced by a fresh one that points back to it; the issue's review-round limit carries over.
- Paperclip: a `start` while the same stage's earlier round still runs on Paperclip (its waiter timed out or died; the task is todo, in progress or in review) waits on that round again instead of starting a new one and pushing. The waiter's timeout counts from its own start (a reattached waiter gets its full time); loop mode has its own `paperclip.loop.timeoutMin` (default 480: a whole code → review loop). On timeout, the attention line says the task is still live and that `issue-miner start <ID>` waits on it again.

- One session per issue now covers Paperclip waiters: while a `paperclip-stage <ID> --run <run>` of this state dir runs (resumed or reattached under another pid), `watch` waits instead of launching another stage, and `start` refuses.

- Paperclip: a stage whose local branch is behind origin (a remote round pushed more) fast-forwards it instead of failing on a non-fast-forward push.

- `advance <ID> qa-briefing --force`: QA runs again on the same target even if its last run there was BLOCKED and nothing looks changed (a fix outside what the QA adapter can see, e.g. shared infra); the adapter gets `lc.qaForceTarget` for that one run and no fallback target is tried.

- `issue-miner paperclip-reattach <ID> [--max-rounds N]`: swap a running Paperclip stage's waiter for one on the current code (no on-exit, the task untouched) and raise the issue's review-round limit; the limit is now read on every poll.

- Paperclip: the shared task rules ask for one root install with the lockfile (no partial installs first) and `pnpm exec` / `pnpm dlx` instead of `npx` in pnpm repos.

- Paperclip: in an isolated (git worktree) workspace the agent stays on the branch Paperclip gave it (switching it fails the run: "Workspace branch changed while remote work was running") and resets it to the issue branch; pushes go to `HEAD:<branch>`.
- Paperclip loop: who blocked a task comes from its activity (Paperclip's recovery vs the agent), not from comments: Paperclip posts its "## Workspace Ready" note under the agent's name.

- Paperclip loop: a task Paperclip itself blocked (its runs could not start, e.g. `setup_failed`) is put back to todo and the agent woken, up to `paperclip.loop.blockedRetries` (2) times, instead of ending the stage at once. A block the agent decided (it commented this round) still ends it; the stage log now says why the task is blocked.

- Node.js 24 or later is required (`engines.node` `>=24`); CI tests Node 24 on Linux and macOS.

- Paperclip: `paperclip.skill` is now off by default (rules inline): Paperclip's sandboxed Claude may not load company skills. With it on, a run reporting "Unknown skill" switches later tasks back to inline rules.
- Paperclip: task text no longer names the local worktree in any spelling (e.g. `../<home>/state/worktrees/<ID>/<repo>`); the agent checks out the branch itself.

- QA briefing can answer "blocked" (a precondition such as an env var or flag the test env will not have): QA stops before creating an env or starting a run.
- `watch`: a failing Linear poll no longer skips the tick's local work (stages waiting for a slot, PR reconcile, CI waits).

- Paperclip tasks carry only their stage's instructions: the shared rules (setup, branch, documents, finishing, roles) live in an `issue-miner-task` skill issue-miner keeps up to date and attaches to its agents (`paperclip.skill`).

- Checks install the worktree's dependencies first (`checks.install`, default `auto` from the lockfile): a branch whose checks span the whole workspace no longer fails on apps the coding agent never installed.

- Paperclip loop mode (`paperclip.loop`): one Paperclip task per issue, reused by every Paperclip stage, with Paperclip's review stage (reviewer agent); you review the PR opened after the loop. Paperclip runs code → review → changes until approved; issue-miner skips its own review of the approved head, stops the loop after `maxRounds` change requests, attaches a watchdog only after a stall, and counts only the round's runs in its cost and log.

- E2E QA waits for the PR's CI: while checks run on the PR head the issue waits in `qa-briefing`; red checks send it back to a fix round with the failed checks (links and `gh run view --log-failed` commands) as a blocking finding, checked again by the follow-up review. Options `qa.waitForCi`, `qa.ciWaitMin`, `qa.ciGraceMin`, `qa.ciFixRounds`, `qa.ciIgnore`.

- QA adapters get issue-miner's adapter API as the factory's second argument (`(qaCfg, api)`: workspace root, `logEvent`, `upsertLifecycle`, the QA run helpers and prompt building blocks; see docs/qa-adapters.md), so an adapter kept outside issue-miner never imports its files.

- QA results: a run with scenarios blocked by the environment and no real failure is BLOCKED (never posted on the PR; the job says to fix the env and re-run), whatever the agent graded it. NOT TESTABLE gaps alone stay PARTIAL. `qa-comment` refuses while the run's own `--comment` post is pending or done (`--force` posts again), and `jobs` shows the PR comment as pending / posted / failed.

- Home folder: installed as a package, `config.json`, `.env` and `state/` live in `~/.issue-miner/` (`ISSUE_MINER_HOME` overrides); a clone keeps them in the clone. `issue-miner init` creates them, `init --launchd` writes the macOS background job. Own QA adapters can sit in `adapters/<name>/` next to `config.json`.
- Approving a plan or moving an issue by hand is logged with where it came from (TUI or shell).
- A PR counts as an issue's own only by its title, head branch or a closing keyword ("Fixes ENG-1"), not a bare mention in its body. `reconcile` no longer marks an issue that never reached a PR stage merged from a search hit; `set-pr <ID> --clear` detaches a wrong PR.
- TUI `c` (check PR) goes through `reconcile`: it used to write "merged" directly, unlogged, even onto on-hold issues and ones following their release. `reconcile` never moves an issue already merged or past it back to "merged". State moves made in the TUI are logged.
- The rebase conflict-marker guard flags only markers the branch adds, not stale ones already on the base branch.

## [0.1.0]

First public release.

- Linear → coding-agent lifecycle: triage (is it already done?), optional plan gate, coding, self-review ↔ fix loop, draft PR, E2E QA ↔ fix loop, a final review at handoff, review-comment fixes.
- One git worktree per issue; sessions run in the issue's repo with its `CLAUDE.md` / `AGENTS.md`, review checklists and skills. Lint / typecheck / test commands run before every review.
- Scheduling: a queue in launch order that says why each issue waits (blockers, slots, busy or paused project, usage gate), fair slots, and stacked work: an issue blocked by an open, QA-checked PR starts on top of it.
- Open PRs are kept mergeable: conflicts with the base branch are rebased (by issue-miner, or by a session when they need judgment) and pushed with `--force-with-lease`; stacked branches follow their parent.
- Merge gate: approve a merge (pinned to the PR head) and `watch` merges once checks pass.
- After the merge: follows the PR through its deploys (e.g. staging on merge, production on a release tag), runs post-deploy checks, flags regressions and drafts a revert or fix PR on request.
- Pluggable QA adapters (`qa.adapter`) with the `command` adapter built in; QA is skipped when the PR head was already tested, or when the briefing judges the PR's own tests enough.
- One-off `review <pr>` and `qa <pr>` jobs, with `--wait`, `--comment` and `--reply-to`.
- Claude plan usage (5-hour and 7-day windows) in `watch`, `status` and the TUI, and a usage gate that holds new sessions near a limit.
- Cost per issue, stage and session (`cost`).
- Live activity feed, `logs`, `status`, `summary`, `reconcile`, `cleanup` and an Ink TUI (Queue / Active / Lifecycle / Jobs tabs, session timeline, `?` keys panel).
- Linear state sync and an optional status comment, with retries on flaky connections.
