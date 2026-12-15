import chalk from 'chalk';
import { spawn } from 'node:child_process';
import { notify } from '../notifier.js';
import { transition } from '../linear-sync.js';

export async function cmdHelp() {
  console.log(`
${chalk.bold('issue-miner')} — poll Linear, route by label, spawn Claude.

${chalk.bold('Commands:')}
  poll            Fetch new assigned issues, route, enqueue, notify.
  watch           Long-running poller + live activity feed. Launches queued issues, advances stages.
                  Flags: --interval=180  --status-every=30  --no-spawn  --no-notify
                         --only ENG-123[,ENG-124]  drive just these (new ones start with triage);
                                                   exits when each is finished (merged / closed / done /
                                                   on hold / failed) or waiting on you (PR to review or
                                                   merge, plan to approve, "needs you" with nothing running)
                         --until-merged             with --only: keep watching until they are finished
                         --until handoff|merged|<state>  with --only: stop when each issue hands over to you
                                                   (handoff), is finished (merged) or reaches <state>; prints
                                                   RESULT <ID> <kind> state=… pr=… qa=… lines and exits
                                                   0 finished · 10 PR ready for you · 11 needs you ·
                                                   12 closed/canceled · 130 Ctrl+C (most urgent wins)
                         --label Bookings[,Payments]  only issues with one of these labels
                         --project <url|slug|name>    only issues in this Linear project (a link with #milestone-… narrows it to that milestone)
                                                   (label + project combine; both refresh every poll;
                                                    Backlog stays untouched unless --include-backlog)
  status          What's running now (stage, elapsed, last action), issues in flight, recent activity.
  summary         PRs opened/merged, Linear issues updated (with links), needs-you, spend.
                  Default window: since the last watch start (also printed when watch stops).
                  Flags: --since 3h | 2d | <date>
  logs            Stream the activity of every issue and job, read-only (no polling, no launches).
                  Flags: --since 1h|2d|<date>  --id ENG-1,job-review (prefix)  --status-every 30 (0 = off)
  logs <ID>       Pretty-print an issue's (or job's) session: messages, tool calls, errors, result.
                  Flags: -f (follow live, incl. next stages; for a job also its QA env and QA run
                  logs, exiting when the job ends)  --all (every stage)  --qa (QA run log)
  list            Show queued issues.
  init            Create your config.json, .env and state/ (in ~/.issue-miner once installed,
                  in the checkout when run from a clone; ISSUE_MINER_HOME overrides). Keeps existing files.
  start [ID]      Open Claude session for next queued issue (or specific ID). Issues of a paused
                  Linear project are skipped; --force starts one anyway.
  skip <ID>       Drop an issue from the queue.
  requeue <ID>    Put an issue that is not running (and has no PR) back in the queue, fresh from Linear:
                  drops its issue-miner state and worktree; blocked issues wait for their blockers.
  reset [--yes]   Forget every in-flight issue (queue, seen, active, lifecycle except merged/closed).
                  Without --yes it only lists what it would drop; lifecycle.json is backed up first.
  debug           Inspect Linear states + assigned issues vs current filters.
  route           Interactively label unrouted issues and enqueue them.
  route <ID> <dir>  Put a tracked issue in another project by hand and pin it there
                    (labels no longer re-route it); \`route <ID> --unpin\` undoes it.
  active          Alias of status.
  done <ID>       Mark a session done (frees a concurrency slot). Use --all to clear all.
                  done <job-id> marks an unfinished one-off job failed.
  lifecycle [st]  Show lifecycle entries (with what each cost), optionally filtered by state.
  cost [ID…]      What issues and jobs cost (sessions' total_cost_usd), most expensive first;
                  with IDs a per-stage breakdown (--sessions: every session).
  stats           Sessions, cost and time per stage, reviews per coded issue (the baseline the
                  architecture review is measured against). Flags: --since 7d|<date>  --repo <dir>  --json
  advance <ID> <state>  Manually transition an issue to a new lifecycle state.
                        advance <ID> qa-briefing --force: QA runs again on the same target even
                        if its last run was BLOCKED and nothing there looks changed (no fallback).
  steer <ID> "<note>" [--then save|rerun|<state>]
                        A note for the issue's agents: every later session (any stage, Paperclip too) gets
                        it in its prompt; the newest note wins over the issue text, plans and reviews.
                        --then rerun: run the current stage again now · --then <state>: move there (and start
                        it when an agent runs it) · default save. steer <ID> alone lists the notes.
  dismiss <ID>          Clear the issue's "needs you" line (you handled it), nothing else changes.
  set-pr <ID> <url>     Attach a PR url to an issue's lifecycle entry. --clear detaches a wrong one.
  pause [ID]            Pause an issue (suppress auto-advance). No arg = list paused.
  resume <ID>           Clear pause marker.
  abort <ID>            Stop the loop: mark failed + paused, free slot.
  triage <ID>           Re-read the issue (comments included) and check whether it still needs work:
                        implement → coding · already done → verified + closed · on hold → flagged.
  approve <ID>          Approve a plan (awaiting-approval → coding). Same as adding the approval label on Linear.
  rebase <ID>           Rebase an open PR on its base branch now (rebase.enabled does it when GitHub reports conflicts).
  release-poll [ID…]    Merged issues (release.enabled): look for their deploys / release tag now (watch does it each tick).
  release-check <ID…>   Run a release check of the issue's deploy now (also past the checks window, or after the release).
                        A named issue merged before release tracking was on starts being followed.
  errors [--since 7d] [--all] [--json]   Errors by kind, newest first. errors ack "<kind>" hides a fixed one until it happens again.
  wait <ID…> [--until handoff|merged|<state>] [--interval 15] [--timeout 2h]
                        Block until the issues reach that point, launching nothing; same RESULT lines and
                        exit codes as watch --until (124 on timeout). For issues already in flight.
  missed <ID|PR> "<finding>"  Record a problem you still found on an issue-miner PR after its reviews: it
                        goes into that repo's coding and review prompts at once. No text: list them.
  learn <repo> [--dry-run]  Turn the repo's new missed findings into rules (review checklists, reviewer
                        agents, AGENTS.md) in a draft PR on the repo.
  supervise [ID…] [--dry-run]  Stages whose process died without its follow-up (reboot, killed wrapper):
                  replay the exit from the session log, relaunch once, or hand to you; QA runs /
                  env creations whose callback never ran are replayed. Runs every watch tick and in reconcile.
  cleanup [ID…] [--dry-run]  Finished issues (merged, released, closed, done, aborted): remove their worktrees
                        (uncommitted changes stashed: \`git stash list\`), merged local branches and QA envs.
                        Runs on merge, in reconcile (TUI R) and every cleanup.intervalMin in watch.
  release-fix <ID>      A regression after a deploy (release-failed): draft a revert or fix PR in a fresh worktree.

${chalk.bold('One-off PR jobs')} (any PR, no Linear issue needed; nothing is written to Linear):
  review <pr>     Fresh headless review of a PR (worktree on its head). Findings stay local unless --comment.
  reconcile [ID…] Catch up with GitHub and Linear: merged / closed PRs, and issues Done or Canceled in Linear
                  (→ done / closed). Skips finished issues and ones with a running session or QA.
  tui             Interactive TUI: queue, running sessions, lifecycle, jobs (same as issue-miner-tui).
  town            Issue Miner Town: the lifecycle as an office in the browser (localhost). --port N (4477), --hours N (12) to replay, --open.
                  --host 0.0.0.0 --public-host NAME (or ISSUE_MINER_TOWN_PUBLIC_HOSTS): serve it under that name, only behind an authenticating proxy.
  up              The town and watch in one process (to run issue-miner as a service): town flags go to the town, the rest to watch.
  qa <pr>         E2E QA of a PR: briefing session + the QA adapter's run. Adapter flags, e.g. --note
                  "<what to test>"; see the adapter's docs. An env the adapter creates is left running,
                  and the result says how to delete it. Stays local unless --comment (posts the
                  result on the PR); "qa-comment <job-id>" posts a finished one afterwards
                  (refused while its post is pending or done; --force posts again).
                  Both take: --wait (block, print the result; exit 1 if the job failed)
                             --reply-to <session>  (send the result to that Claude Code session)
                  <pr> = PR url | owner/repo#N | repo#N
  jobs [job-id]   List recent jobs, or print one job's result.
  help            Show this message.

${chalk.bold('Configure:')} edit ${chalk.yellow('config.json')} and ${chalk.yellow('.env')}.
`);
}
