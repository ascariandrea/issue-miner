import chalk from 'chalk';
import { existsSync, readFileSync } from 'node:fs';
import { loadConfig } from '../config.js';
import { clearActive, isPaused, markExiting, clearExiting } from '../active.js';
import { notify } from '../notifier.js';
import { clearReview } from '../reviews.js';
import { AGENT_STAGES, TESTED_VERDICTS } from '../stages.js';
import { transition } from '../linear-sync.js';
import { scenarioStats, describeStats, writeQaResult } from '../qa.js';
import { qaAdapter } from '../qa-adapter.js';
import { removeIssueWorktree, branchCommitsAhead } from '../worktree.js';
import { logEvent } from '../events.js';
import { generatedFile } from '../generated.js';
import { ON_EXIT_HANDLERS, checkTransition } from '../on-exit.js';
import { deleteFailedEnv } from '../qa-envs.js';
import { latestLog } from '../session-log.js';
import { getLifecycle, upsertLifecycle, defaultNext } from '../lifecycle.js';
import { isJobId } from '../jobs.js';
import { readRunAttention } from '../paperclip.js';
import { onJobExit, onJobQaDone, onJobQaProvisioned } from '../job-commands.js';
import { launchIfSlot, needsHuman, runHook, stateAfterTriage } from '../cli/flow.js';
import { cleanupAfterPr, onMerged } from '../cli/pr-flow.js';
import { afterPrOpened, finalReviewApplies, handOver, launchQaReport, readyAfterQa, redeployQa, startQa } from '../cli/qa-flow.js';
import { releaseStagePassed } from '../cli/release-flow.js';
import { planLimitHit, staleExit } from '../cli/supervise.js';
import { getFlag, truncateText } from '../cli/util.js';

/**
 * Internal: invoked when a spawned agent session exits (shell trap for
 * terminal tabs, the detached wrapper for headless). Clears the lockfile,
 * advances the lifecycle state, auto-launches the next stage (when
 * applicable), and fires the user-configured onExit hook.
 *
 * Transitions on exit:
 *   planning    → awaiting-approval
 *   coding      → reviewing
 *   reviewing   → fixing  (loop until maxFixRounds) | opening-pr
 *   fixing      → reviewing
 *   opening-pr  → qa-briefing (qa.enabled) | pr-open
 *   qa-briefing → qa-running (QA run launched) | pr-open (skipped / invalid brief)
 *   qa-fixing   → qa-briefing
 *   pr-fixing   → pr-open
 */
/**
 * This session's exit is being handled: the supervisor must never replay it (an on-exit that
 * stops on "needs you" leaves the issue in its stage, and a replay would run it again every
 * tick), and can tell a slow on-exit (onExitPid alive) from a finished one.
 */
function markExitHandled(identifier, rc) {
  const lc = getLifecycle(identifier);
  if (!lc?.session || lc.session.stage !== lc.state) return;
  upsertLifecycle(identifier, { session: { ...lc.session, exitedAt: new Date().toISOString(), exitRc: rc, onExitPid: process.pid } });
}

export async function cmdOnExit(args) {
  const identifier = args[0];
  if (identifier && !isJobId(identifier)) markExiting(identifier);
  try { await onExit(args); } finally { if (identifier) clearExiting(identifier); }
}

async function onExit(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner on-exit <ID> [--rc <n>] [--run <token>]');
  const rcIdx = args.indexOf('--rc');
  const rc = rcIdx !== -1 ? parseInt(args[rcIdx + 1] ?? '0', 10) : 0;
  const runIdx = args.indexOf('--run');
  const run = runIdx !== -1 ? (args[runIdx + 1] ?? null) : null;

  if (isJobId(identifier)) {
    await onJobExit(identifier, rc, loadConfig());
    return;
  }

  // Only the issue's current session may advance it. A stale one (relaunched, or the
  // issue stepped on by hand while it ran) exiting must not run its stage's transition
  // again: that is how one issue ended up creating its QA env twice.
  const stale = staleExit(identifier, run);
  if (stale) {
    if (stale.ownsSlot) clearActive(identifier);
    logEvent(identifier, 'info', `${stale.reason} — exit (rc=${rc}) ignored, nothing advanced`);
    console.log(chalk.yellow(`[on-exit] ${identifier}: ${stale.reason} — ignored.`));
    return;
  }

  clearActive(identifier);
  markExitHandled(identifier, rc);

  let cfg;
  try { cfg = loadConfig(); } catch { return; }

  // Safety: if the agent exited non-zero (crash, Ctrl-C, budget cap), do NOT
  // auto-advance. Otherwise a failed launch can cascade endlessly.
  if (rc !== 0) {
    const lc = getLifecycle(identifier);
    // The session stopped on the Claude plan limit: nothing is wrong with the stage. Wait for the
    // reset (watch relaunches stages awaiting a slot; the usage gate holds them until then).
    const limit = lc && planLimitHit(latestLog(identifier));
    if (limit) {
      await transition(identifier, { awaitingSlot: true, attention: null }, cfg);
      logEvent(identifier, 'info', `the ${lc.state} session stopped on the Claude plan limit (${limit}) — the stage starts again after the reset`);
      console.log(chalk.yellow(`[on-exit] ${identifier}: plan limit (${limit}) — ${lc.state} waits for the reset.`));
      return;
    }
    if (lc) {
      // A Paperclip stage that said why it stopped (diverged branch, task still live…).
      const why = readRunAttention(identifier, run);
      await needsHuman(identifier, why ? `the ${lc.state} stage stopped (exit ${rc}): ${why}` : `the ${lc.state} session exited with code ${rc}. \`issue-miner logs ${identifier}\` shows where it failed; then \`issue-miner start ${identifier}\` to retry the stage.`, cfg);
    }
    console.log(chalk.yellow(`[on-exit] ${identifier} exited rc=${rc} — auto-advance suppressed.`));
    if (!lc) logEvent(identifier, 'error', `session exited rc=${rc}`);
    return;
  }

  if (isPaused(identifier)) {
    console.log(chalk.yellow(`[on-exit] ${identifier} is paused — auto-advance suppressed. \`issue-miner resume ${identifier}\` to continue.`));
    return;
  }

  const lc = getLifecycle(identifier);
  if (!lc) {
    console.log(chalk.dim(`[on-exit] ${identifier} has no lifecycle entry — nothing to advance`));
    await runHook(cfg.hooks?.onExit, identifier);
    return;
  }

  const previous = lc.state;
  let next = defaultNext(previous);
  let relaunch = false; // the same stage once more (a review that skipped its required skills)
  const patch = { attention: null };
  const fixRound = lc.fixRound ?? 0;

  const handler = ON_EXIT_HANDLERS[previous];
  if (handler) {
    const deps = { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText };
    const res = await handler({ identifier, lc, cfg, patch, fixRound, next, deps });
    if (res.stop) return;
    next = checkTransition(identifier, previous, res.next);
    relaunch = Boolean(res.relaunch);
  }

  patch.state = next;
  await transition(identifier, patch, cfg);
  console.log(chalk.cyan(`[on-exit] ${identifier}: ${previous} → ${next}`));
  if (patch.attention) notify({ title: `issue-miner: ${identifier} needs you`, message: patch.attention });

  if (AGENT_STAGES.has(next) && (next !== previous || relaunch)) launchIfSlot(identifier, cfg, 'on-exit');

  if (next === 'merged') await onMerged(identifier, cfg);
  if (next === 'closed') await cleanupAfterPr(identifier, cfg);
  if (next === 'done' || next === 'on-hold') {
    // Nothing gets built: drop the worktree triage looked at — unless its branch already holds
    // work (an issue re-triaged mid-way), which a person may want to pick up from there.
    const now = getLifecycle(identifier) ?? {};
    const ahead = branchCommitsAhead(now);
    if (ahead) logEvent(identifier, 'info', `worktree kept: ${now.branch} has ${ahead} commit(s) of work (${now.worktreePath})`);
    else {
      const res = removeIssueWorktree(now);
      if (!res.ok) logEvent(identifier, 'info', `worktree kept: ${res.reason}`);
    }
  }
  await runHook(cfg.hooks?.onExit, identifier);
}

/**
 * Internal: invoked by the detached QA wrapper when the QA run exits.
 *   PASS                         → pr-open
 *   FAIL, rounds left            → qa-fixing
 *   FAIL (cap) / BLOCKED / ERROR → pr-open + needs-human
 */
export async function cmdQaDone(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner qa-done <ID> --rc <n> --log <path>');
  const rc = parseInt(getFlag(args, '--rc', '0'), 10);
  const logPath = getFlag(args, '--log', null);
  const cfg = loadConfig();
  if (isJobId(identifier)) {
    await onJobQaDone(identifier, rc, logPath, cfg);
    return;
  }

  const result = qaAdapter.parseLog(logPath, rc);
  writeQaResult(identifier, result);
  let lc = getLifecycle(identifier);
  if (!lc) return;
  // A forced QA (advance … qa-briefing --force) is one run: the next one checks as usual.
  const forced = Boolean(lc.qaForceTarget);
  if (forced) lc = upsertLifecycle(identifier, { qaForceTarget: null });
  try { qaAdapter.afterRun?.({ identifier, lc, result }); } catch (err) { logEvent(identifier, 'error', `after the QA run: ${err.message}`); }
  if (lc.state !== 'qa-running') {
    console.log(chalk.yellow(`[qa-done] ${identifier} is in ${lc.state}, not qa-running — result saved, lifecycle untouched.`));
    return;
  }
  // The adapter may retry a run that was blocked before it started on another target
  // (e.g. a local tree that would not come up → a QA env): a new briefing, no fix round used.
  const fallback = !forced && !isPaused(identifier) && qaAdapter.fallbackAfterBlocked?.({ identifier, lc, result, cfg });
  if (fallback) {
    logEvent(identifier, 'info', fallback.reason);
    await transition(identifier, { state: 'qa-briefing', qa: { verdict: result.verdict, report: result.report, finishedAt: result.at }, ...fallback.patch }, cfg);
    launchIfSlot(identifier, cfg, 'qa-done');
    return;
  }

  const qaRound = lc.qaRound ?? 0;
  const qa = { verdict: result.verdict, runDir: result.runDir, report: result.report, finishedAt: result.at };
  // What this run tested: a later QA on the same head is skipped (qaUnchanged).
  if (TESTED_VERDICTS.has(result.verdict) && lc.qaHead) upsertLifecycle(identifier, { qaTested: { head: lc.qaHead, verdict: result.verdict, at: result.at ?? new Date().toISOString() } });
  // Only a real verdict is reported: a BLOCKED / ERROR run gets unblocked locally and re-run first.
  const duties = qaAdapter.reportDuties(result, { comment: cfg.qa.report.enabled && Boolean(lc.prUrl) }, cfg);
  if (duties) launchQaReport(identifier, lc, result, duties, cfg);
  console.log(chalk.cyan(`[qa-done] ${identifier}: verdict=${result.verdict} exit=${result.exitCode}`));
  logEvent(identifier, 'info', `E2E QA verdict ${result.verdict} (exit ${result.exitCode})${result.runDir ? ` · ${result.runDir}` : ''}`);

  if (isPaused(identifier)) {
    await transition(identifier, { state: 'pr-open', qa }, cfg);
    return;
  }
  if (result.verdict === 'PASS') {
    await handOver(identifier, lc, cfg, { qa, attention: null }, 'E2E QA passed');
    notify({ title: `issue-miner: ${identifier} QA passed`, message: lc.prUrl ?? '' });
    return;
  }
  if (result.verdict === 'FAIL' && qaRound < cfg.qa.maxQaRounds) {
    await transition(identifier, { state: 'qa-fixing', qa }, cfg);
    launchIfSlot(identifier, cfg, 'qa-done');
    return;
  }
  const st = scenarioStats(result.report);
  const where = result.runDir ?? result.logPath;
  const gap = st.firstGap ? ` First gap: ${truncateText(st.firstGap, 160)}` : '';
  // PARTIAL with nothing failing: what could run passed, the rest needs a person to judge.
  // Informational, not "needs you".
  if (result.verdict === 'PARTIAL' && !st.fail && st.pass >= st.notTestable + st.blocked) {
    logEvent(identifier, 'info', `E2E QA partial: ${describeStats(st)}.${gap} Report: ${where}`);
    if (finalReviewApplies({ ...lc, identifier }, cfg)) {
      clearReview(identifier);
      await transition(identifier, { state: 'final-reviewing', qa: { ...qa, stats: st }, attention: null, finalRound: 0, lastReview: null, reviewRetry: null, readyWhy: null }, cfg);
      launchIfSlot(identifier, cfg, 'qa-done');
    } else await transition(identifier, { state: 'pr-open', qa: { ...qa, stats: st }, attention: null }, cfg);
    return;
  }
  const reason = result.verdict === 'FAIL'
    ? `E2E QA still fails after ${qaRound} fix round(s) (${describeStats(st)}).`
    : result.verdict === 'PARTIAL'
      ? `E2E QA mostly untested (${describeStats(st)}): check whether the gaps matter.${gap}`
      : result.verdict === 'BLOCKED' && result.blockedReason && !(st.pass + st.fail + st.notTestable + st.blocked)
      ? `E2E QA blocked before it started: ${result.blockedReason}`
      : result.verdict === 'BLOCKED'
      ? `E2E QA could not test the change (${describeStats(st)}).${gap}`
      : `E2E QA ended ${result.verdict} (exit ${result.exitCode}): the QA run stopped before or during the run — see the log.`;
  await needsHuman(identifier, `${reason} Report: ${where}`, cfg, { state: 'pr-open', qa: { ...qa, stats: st } });
}

/**
 * Internal: invoked by the detached provisioning wrapper (the QA adapter's launchProvision).
 *   ready (rc 0)        → wait for the env's public hosts → qa-running (QA against the new env)
 *   timeout / failure   → pr-open + needs-human (nothing posted anywhere)
 */
export async function cmdQaProvisioned(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner qa-provisioned <ID> --rc <n> --log <path>');
  const rc = parseInt(getFlag(args, '--rc', '0'), 10);
  const cfg = loadConfig();
  if (isJobId(identifier)) {
    await onJobQaProvisioned(identifier, rc, cfg);
    return;
  }
  const lc = getLifecycle(identifier);
  if (lc?.state !== 'qa-provisioning') return;
  const env = lc.qaEnv ?? {};

  const failed = async (reason) => needsHuman(identifier, `${reason} — \`issue-miner logs ${identifier} --qa\`. Fix the env, then \`issue-miner advance ${identifier} qa-briefing\` to retry QA.`, cfg,
    { state: 'pr-open', qa: { verdict: 'BLOCKED', reason, logPath: env.logPath } });

  if (rc !== 0) {
    const logText = env.logPath && existsSync(env.logPath) ? readFileSync(env.logPath, 'utf8') : '';
    await failed(qaAdapter.provisionFailureReason(env, rc, logText, cfg));
    deleteFailedEnv(identifier, env);
    return;
  }
  if (env.redeploying) upsertLifecycle(identifier, { qaEnv: { ...env, redeploying: false } });

  const ready = await qaAdapter.waitEnvReady(env, cfg, (msg) => logEvent(identifier, 'info', msg), {
    brief: lc.qaPending?.brief ?? '', prUrl: lc.prUrl ?? null, ours: true,
    deps: (msg) => logEvent(identifier, 'deps', msg, { stage: 'qa-provisioning' }),
  });
  if (!ready.ok) {
    await failed(ready.reason);
    return;
  }
  if (getLifecycle(identifier)?.state !== 'qa-provisioning') return;
  // It exists and is ours, whatever an earlier check thought while it was being created.
  if (!env.created || env.goneAt) upsertLifecycle(identifier, { qaEnv: { ...getLifecycle(identifier).qaEnv, created: true, goneAt: null } });
  const hosts = ready.hosts ?? [];

  logEvent(identifier, 'info', `QA env ${env.ns} ready${hosts.length ? ` (${hosts.join(', ')} reachable)` : ''}`);
  const pending = lc.qaPending ?? { args: [], brief: '' };
  const runArgs = qaAdapter.envRunArgs(env, pending.args);
  const run = qaAdapter.launchRun(identifier, { args: runArgs, brief: pending.brief }, cfg, { prUrl: lc.prUrl, branch: env.branch });
  await transition(identifier, {
    state: 'qa-running',
    qaPending: null,
    qaLast: { mode: 'qa', args: runArgs, brief: pending.brief.replace(/\n\nRe-run after fixes[\s\S]*$/, '') },
    qa: { verdict: 'RUNNING', logPath: run.logPath, pid: run.pid ?? null, startedAt: new Date().toISOString() },
  }, cfg);
  logEvent(identifier, 'launch', `E2E QA run started (${runArgs.join(' ')}) — \`issue-miner logs ${identifier} --qa\``, { stage: 'qa-running', logPath: run.logPath });
}

/**
 * `issue-miner hook guard-generated`: a Claude Code PreToolUse hook (agent-settings.json) for
 * issue-miner's sessions. It reads the tool call on stdin and blocks (exit 2, reason on stderr,
 * which the agent sees) an Edit / Write of a generated file (review.generatedPaths globs, or
 * mostly bot commits on the default branch) — before the edit, instead of a review round later.
 */
export async function cmdHook(args) {
  if (args[0] !== 'guard-generated') throw new Error('Usage: issue-miner hook guard-generated  (stdin: the PreToolUse JSON)');
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return; }
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  let cfg;
  try { cfg = loadConfig(); } catch { return; }
  const hit = generatedFile(file, { cwd: input.cwd ?? process.cwd(), ...cfg.review });
  if (!hit) return;
  process.stderr.write(`issue-miner: ${hit.file} is a generated file (${hit.why === 'glob' ? 'matches review.generatedPaths' : 'its recent commits on the default branch are a bot\'s'}). Do not edit it by hand: change its source, or leave it to its generator and say so in your final message.\n`);
  process.exitCode = 2;
}
