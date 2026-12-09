import chalk from 'chalk';
import { spawn } from 'node:child_process';
import { listActive, clearActive, isPaused } from '../active.js';
import { notify } from '../notifier.js';
import { AGENT_STAGES } from '../stages.js';
import { logEvent } from '../events.js';
import { findDrift } from '../supervisor.js';
import { AGENT_BIN } from '../qa.js';
import { STATE_DIR } from '../config.js';
import { resolve as resolvePath } from 'node:path';
import { sessionResultText } from '../session-log.js';
import { loadLifecycle, getLifecycle, upsertLifecycle } from '../lifecycle.js';
import { launchIfSlot, needsHuman } from './flow.js';
import { pidAlive, sleep } from './util.js';

/**
 * `issue-miner reconcile [ID…]`: catch up with GitHub and Linear for every
 * unfinished issue nothing is running for (or the given ids).
 *   GitHub: PR merged → merged, closed without merging → closed (worktree and
 *   our QA env removed), replaced by another PR → follow it.
 *   Linear: issue Done → done, Canceled / Duplicate → aborted (same cleanup; a session
 *   still running for it is stopped).
 *   Releases: merged issues waiting on a deploy or a release tag are polled now; a deploy
 *   already past its checks window passes its stage without regression checks.
 *   Queue: entries of issues finished on Linear, or already tracked, are dropped.
 * `watch` does the GitHub part only for issues in its scope.
 */
/** Run `issue-miner <args…>` detached (a replayed on-exit / QA callback); its pid. */
export function spawnSelf(args, logName) {
  const log = resolvePath(STATE_DIR, logName);
  const child = spawn('bash', ['-c', 'node "$0" "$@" >>"$LOG" 2>&1', AGENT_BIN, ...args], {
    detached: true, stdio: 'ignore', env: { ...process.env, LOG: log },
  });
  child.unref();
  return child.pid;
}

/**
 * The supervisor (lib/supervisor.js): stages whose process died without its follow-up are
 * advanced (replayed exit), relaunched or handed to you. Returns what it did.
 */
export async function superviseDrift(cfg, { inScope = () => true, dryRun = false } = {}) {
  const drift = findDrift(loadLifecycle(), { agentStages: AGENT_STAGES, paused: isPaused, stallMin: cfg.qa?.stallMin ?? 60, stageMaxMin: cfg.stageMaxMin ?? 60, onExitMaxMin: cfg.onExitMaxMin ?? 30 })
    .filter((d) => inScope(d.id));
  for (const d of drift) {
    const what = { 'on-exit': `advancing it (exit ${d.rc})`, relaunch: 'relaunching the stage', 'needs-human': 'handing it to you', 'qa-done': 'reading the QA result', 'qa-provisioned': 'checking the env', flag: 'flagged', 'flag-session': 'flagged', 'flag-on-exit': 'handing it to you' }[d.action];
    console.log(chalk.yellow(`[supervisor] ${d.id}: ${d.reason} — ${what}${dryRun ? ' (dry run)' : ''}`));
    if (dryRun) continue;
    const lc = getLifecycle(d.id);
    if (d.action !== 'flag' && d.action !== 'flag-session') logEvent(d.id, 'info', `supervisor: ${d.reason} — ${what}`);
    switch (d.action) {
      case 'on-exit': {
        // The replay becomes the session's process: the next tick sees it alive, not dead again.
        const pid = spawnSelf(['on-exit', d.id, '--rc', String(d.rc), ...(d.run ? ['--run', d.run] : [])], `on-exit-${d.id}.log`);
        upsertLifecycle(d.id, { session: { ...lc.session, pid } });
        break;
      }
      case 'relaunch': {
        clearActive(d.id);
        const n = lc.supervisor?.stage === lc.state ? (lc.supervisor.relaunches ?? 0) : 0;
        upsertLifecycle(d.id, { awaitingSlot: true, awaitingSince: new Date().toISOString(), supervisor: { stage: lc.state, relaunches: n + 1, at: new Date().toISOString() } });
        launchIfSlot(d.id, cfg, 'supervisor');
        break;
      }
      case 'needs-human':
        clearActive(d.id);
        await needsHuman(d.id, `${d.reason}. \`issue-miner logs ${d.id}\` shows where it stopped; \`issue-miner start ${d.id}\` to retry the stage.`, cfg);
        break;
      case 'qa-done':
      case 'qa-provisioned': {
        const args = [d.action, d.id, '--rc', d.action === 'qa-done' ? '1' : '0', ...(d.logPath ? ['--log', d.logPath] : [])];
        const pid = spawnSelf(args, `${d.action}-${d.id}.log`);
        upsertLifecycle(d.id, { qa: { ...lc.qa, pid } });
        break;
      }
      case 'flag-session':
        upsertLifecycle(d.id, { session: { ...lc.session, longFlagged: true } });
        logEvent(d.id, 'info', `supervisor: ${d.reason}; it is left running`);
        notify({ title: `issue-miner: ${d.id} running long`, message: d.reason });
        break;
      case 'flag-on-exit':
        // Left running (it may still finish); a person decides whether to kill it.
        upsertLifecycle(d.id, { session: { ...lc.session, onExitFlagged: true } });
        await needsHuman(d.id, `${d.reason}. Kill pid ${lc.session?.onExitPid} if it is stuck, then \`issue-miner start ${d.id}\` to retry the stage.`, cfg);
        break;
      case 'flag':
        upsertLifecycle(d.id, { qa: { ...lc.qa, stallFlagged: true } });
        logEvent(d.id, 'info', `supervisor: ${d.reason} — \`issue-miner logs ${d.id} --qa\`; it is left running`);
        notify({ title: `issue-miner: ${d.id} QA silent`, message: d.reason });
        break;
      default:
        break;
    }
  }
  return drift;
}

/**
 * A headless session whose process is gone but never ran on-exit (killed,
 * reboot, OOM) would hold its slot forever: free it and ask for a human.
 */
export async function reapVanishedSessions(cfg) {
  for (const s of listActive()) {
    if (!s.pid || pidAlive(s.pid) !== false) continue;
    if (Date.now() - new Date(s.spawnedAt).getTime() < 60_000) continue;
    // on-exit may be finishing right now; give it a moment before reaping.
    await sleep(1500);
    if (!listActive().some((a) => a.identifier === s.identifier && a.pid === s.pid)) continue;
    clearActive(s.identifier);
    const lc = getLifecycle(s.identifier);
    await needsHuman(s.identifier, `the ${lc?.state ?? ''} session process disappeared without finishing (killed or machine slept/rebooted). \`issue-miner logs ${s.identifier}\` to see where it stopped, \`issue-miner start ${s.identifier}\` to retry.`, cfg);
  }
}

/** "5-hour limit · resets 12:20pm" when a session stopped on the Claude plan limit, else null. */
export function planLimitHit(logPath) {
  const text = sessionResultText(logPath) ?? '';
  const m = /hit your ([^·\n]*limit)(?:\s*·\s*(resets[^\n]*))?/i.exec(text);
  return m ? [m[1].trim(), m[2]?.trim()].filter(Boolean).join(' · ') : null;
}

/**
 * Why a session's exit must not advance the issue, or null when it may.
 *   run — the token the session was launched with (`--run`; null from wrappers
 *         started before tokens existed)
 * `ownsSlot`: the exiting session is still the one holding the issue's active slot.
 */
export function staleExit(identifier, run) {
  const lc = getLifecycle(identifier);
  const session = lc?.session;
  if (!session?.run) return null; // launched before run tokens: old behaviour
  if (run !== session.run) {
    return { ownsSlot: false, reason: `an old session (${run ? `run ${run}` : 'launched before run tokens'}) exited; the current one is the ${session.stage} run ${session.run}` };
  }
  if (session.stage !== lc.state) {
    return { ownsSlot: true, reason: `the ${session.stage} session exited, but the issue moved to ${lc.state} while it ran` };
  }
  return null;
}
