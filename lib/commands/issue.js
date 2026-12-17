import chalk from 'chalk';
import { loadConfig } from '../config.js';
import { makeClient, fetchIssueByIdentifier, fetchAllAssignedRaw, fetchTeamStates, fetchIssueProject } from '../linear.js';
import { projectDirFor, routeIssue } from '../router.js';
import { fetchAvailableLabels, addLabelToIssue } from '../labels.js';
import { listActive, countActive, clearActive, clearAllActive, setPaused, clearPaused, listPaused, liveSession, isPaused } from '../active.js';
import { addSteer, readSteer } from '../steer.js';
import { SELF_REVIEW_LOOP } from '../states.js';
import { select } from '@inquirer/prompts';
import { loadQueue, saveQueue, loadSeen, saveSeen, enqueueIssue, removeFromQueue, takeNext } from '../queue.js';
import { notify } from '../notifier.js';
import { launchStage, AGENT_STAGES } from '../stages.js';
import { transition } from '../linear-sync.js';
import { removeIssueWorktree } from '../worktree.js';
import { stackableReason, MERGED_STATES } from '../stack.js';
import { logEvent } from '../events.js';
import { usageGate } from '../usage.js';
import { STATE_DIR } from '../config.js';
import { writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { prLink } from '../links.js';
import { loadLifecycle, getLifecycle, upsertLifecycle, removeLifecycle, STATES } from '../lifecycle.js';
import { isProjectPaused } from '../scheduler.js';
import { isJobId, getJob, failJob, jobPid, FINISHED as JOB_FINISHED } from '../jobs.js';
import { launchIfSlot, printUnroutable, queueEntry, refreshIssueContext, runPoll, seedFromQueueItem, triageIssue } from '../cli/flow.js';
import { afterPrOpened } from '../cli/qa-flow.js';
import { pidAlive } from '../cli/util.js';

export async function cmdPoll() {
  const cfg = loadConfig();
  const r = await runPoll(cfg);
  for (const item of r.newItems) {
    notify({
      title: `Linear: ${item.identifier}`,
      message: `${item.title}\n→ ${item.projectRel}`,
    });
  }
  console.log(chalk.cyan(`[poll] fetched=${r.fetched} added=${r.added} skipped(no-route)=${r.skippedNoRoute} queue=${r.queueSize}`));
  printUnroutable(r.unroutable);
}

/**
 * `issue-miner requeue <ID>`: put an issue that is not running back in the queue, fresh from
 * Linear (e.g. one triage put on hold only because of a blocker the scheduler now handles).
 * Drops its issue-miner state and worktree; nothing on Linear or GitHub changes.
 */
export async function cmdRequeue(args) {
  const identifier = args[0]?.toUpperCase();
  if (!identifier) throw new Error('Usage: issue-miner requeue <ID>');
  const cfg = loadConfig();
  const lc = getLifecycle(identifier);
  if (lc && listActive().some((a) => a.identifier === identifier)) throw new Error(`${identifier} has a running session (${lc.state}); wait for it or \`issue-miner abort ${identifier}\` first.`);
  if (lc?.prUrl) throw new Error(`${identifier} already has a PR (${lc.prUrl}): requeueing would start it over. Use \`issue-miner advance\` instead.`);
  const issue = await fetchIssueByIdentifier(makeClient(cfg.apiKey), identifier);
  if (!issue) throw new Error(`Issue ${identifier} not found.`);
  const project = routeIssue(issue, cfg);
  if (!project) throw new Error(`No project routing for ${identifier} (labels: ${issue.labels.join(',') || 'none'}).`);
  if (lc) {
    const res = removeIssueWorktree(lc);
    if (!res.ok) throw new Error(`could not remove its worktree (${res.reason}); commit or remove it, then retry.`);
    clearPaused(identifier);
    removeLifecycle(identifier);
  }
  const queue = loadQueue();
  enqueueIssue(queue, queueEntry(issue, project));
  saveQueue(queue);
  logEvent(identifier, 'info', `requeued${lc ? ` (was ${lc.state})` : ''}: the scheduler starts it${issue.blockedBy?.length ? ` once ${issue.blockedBy.join(', ')} is merged or done on Linear` : ''}`);
  console.log(chalk.green(`${identifier} requeued${lc ? ` (was ${lc.state})` : ''}.`) + chalk.dim(issue.blockedBy?.length ? ` Blocked by ${issue.blockedBy.join(', ')}: waits for it.` : ''));
}

export async function cmdStart(args) {
  const cfg = loadConfig();
  const queue = loadQueue();
  let entry;
  const identifier = args.find((a) => !a.startsWith('-'));

  if (identifier) {
    entry = queue.items.find((i) => i.identifier === identifier);
    // Already tracked: its lifecycle entry has everything (Linear is re-read below, best-effort).
    const tracked = !entry && getLifecycle(identifier);
    if (tracked) entry = { ...tracked, identifier };
    if (!entry) {
      const client = makeClient(cfg.apiKey);
      const fresh = await fetchIssueByIdentifier(client, identifier);
      if (!fresh) throw new Error(`Issue ${identifier} not found.`);
      const project = routeIssue(fresh, cfg);
      if (!project) throw new Error(`No project routing for ${identifier} (labels: ${fresh.labels.join(',') || 'none'}).`);
      entry = {
        ...fresh,
        projectRel: project.rel,
        projectAbs: project.abs,
      };
    }
  } else {
    entry = takeNext(queue);
    if (!entry) throw new Error(queue.items.length ? 'Every queued issue belongs to a paused Linear project.' : 'Queue empty. Run `issue-miner poll` first.');
  }

  // A paused Linear project starts nothing, unless asked explicitly with --force.
  if (!getLifecycle(entry.identifier) && entry.linearProject) {
    const fresh = await fetchIssueProject(makeClient(cfg.apiKey), entry.identifier).catch(() => null);
    if (fresh) entry.linearProject = fresh;
    if (isProjectPaused(entry) && !args.includes('--force')) {
      throw new Error(`${entry.identifier} belongs to the paused Linear project "${entry.linearProject.name}". Resume the project, or \`issue-miner start ${entry.identifier} --force\`.`);
    }
  }

  console.log(chalk.cyan(`→ Launching Claude at workspace root, working in ${entry.projectRel ?? 'the workspace root'}`));
  console.log(chalk.dim(`  Issue: ${entry.identifier} ${entry.title}`));

  const gate = usageGate(cfg.usageGate);
  if (gate && process.stdin.isTTY) {
    console.log(chalk.yellow(`⚠ Claude usage ${gate.reason}: watch holds new sessions until it resets.`));
    const proceed = await select({
      message: 'Start this one anyway?',
      choices: [
        { name: 'No, wait for the reset', value: false },
        { name: 'Yes, start it now', value: true },
      ],
    });
    if (!proceed) return;
  }

  const activeNow = countActive();
  if (activeNow >= cfg.maxConcurrent && !process.stdin.isTTY) {
    // No terminal to ask "launch anyway?" (Issue Miner Town, scripts): a tracked issue waits for a slot.
    const lc = getLifecycle(entry.identifier);
    if (lc && AGENT_STAGES.has(lc.state)) {
      upsertLifecycle(entry.identifier, { awaitingSlot: true });
      console.log(chalk.yellow(`${activeNow}/${cfg.maxConcurrent} sessions busy: ${entry.identifier} waits for a slot, watch starts ${lc.state} when one frees.`));
      return;
    }
    if (lc) throw new Error(`${entry.identifier} is in state "${lc.state}", which has no agent stage to start.`);
    throw new Error(`${activeNow}/${cfg.maxConcurrent} sessions busy; not starting ${entry.identifier} over the limit without a terminal to confirm.`);
  }
  if (activeNow >= cfg.maxConcurrent) {
    console.log(chalk.yellow(`⚠ ${activeNow}/${cfg.maxConcurrent} sessions already active.`));
    const proceed = await select({
      message: 'Launch anyway?',
      choices: [
        { name: 'No, abort', value: false },
        { name: 'Yes, launch over the limit', value: true },
      ],
    });
    if (!proceed) return;
  }

  // Seed the lifecycle entry if not already tracked (planning or coding).
  const existing = getLifecycle(entry.identifier);
  if (!existing && cfg.stacking.enabled && entry.blockedBy?.length) {
    const lifecycle = loadLifecycle();
    const running = new Set(listActive().map((a) => a.identifier));
    entry.stackIds = entry.blockedBy.filter((id) => !MERGED_STATES.has(lifecycle[id]?.state) && !stackableReason(lifecycle[id], { qaEnabled: cfg.qa.enabled, running: running.has(id) }));
    if (entry.stackIds.length) console.log(chalk.dim(`  stacked on ${entry.stackIds.join(', ')}`));
  }
  if (!existing) {
    await transition(entry.identifier, seedFromQueueItem(entry, cfg), cfg);
  } else if (!AGENT_STAGES.has(existing.state)) {
    throw new Error(`${entry.identifier} is in state "${existing.state}", which has no agent stage to start.`);
  } else {
    await refreshIssueContext(entry.identifier, cfg);
    // --force on a QA briefing: test again even if the PR head already got a verdict.
    if (existing.state === 'qa-briefing' && args.includes('--force')) upsertLifecycle(entry.identifier, { qaForce: true });
  }

  const started = launchStage(entry.identifier, cfg);
  if (started?.skipped) console.log(chalk.yellow(started.skipped));
  upsertLifecycle(entry.identifier, { awaitingSlot: false });
  removeFromQueue(queue, entry.identifier);
  saveQueue(queue);
}

/** (Re-)check whether an issue still needs implementing: tracked or not, queued or not. */
export async function cmdTriage(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner triage <ID>');
  await triageIssue(identifier.toUpperCase(), loadConfig());
}

export async function cmdDone(args) {
  const identifier = args[0];
  if (identifier === '--all') {
    clearAllActive();
    console.log(chalk.dim('Cleared all active sessions.'));
    return;
  }
  if (!identifier) throw new Error('Usage: issue-miner done <ID> | <job-id> | --all');
  if (isJobId(identifier)) {
    const job = getJob(identifier);
    if (!job) throw new Error(`no job ${identifier}`);
    if (JOB_FINISHED.has(job.state)) {
      console.log(chalk.yellow(`${identifier} already finished (${job.state}).`));
      return;
    }
    const pid = jobPid(job);
    failJob(identifier, `marked finished by hand (\`issue-miner done\`) during ${job.phase}`);
    console.log(chalk.dim(`Marked ${identifier} failed.`));
    if (pidAlive(pid)) console.log(chalk.yellow(`  its process (pid ${pid}) is still running — kill it if it should stop.`));
    return;
  }
  const ok = clearActive(identifier);
  console.log(ok ? chalk.dim(`Marked ${identifier} done.`) : chalk.yellow(`No active session for ${identifier}.`));
}

// Set by the TUI on the commands it runs; read once and dropped, so sessions this process
// launches do not inherit it.
const VIA = process.env.ISSUE_MINER_VIA;
delete process.env.ISSUE_MINER_VIA;

/** Where a by-hand command came from, for the activity feed: the TUI, or a shell (and its parent). */
function byHand() {
  if (VIA) return VIA;
  return `\`issue-miner ${process.argv.slice(2).join(' ')}\` from a shell, parent pid ${process.ppid}`;
}

export async function cmdApprove(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner approve <ID>');
  const cfg = loadConfig();
  const lc = getLifecycle(identifier);
  if (lc?.state !== 'awaiting-approval') throw new Error(`${identifier} is not awaiting approval (state=${lc?.state ?? 'untracked'}).`);
  logEvent(identifier, 'info', `plan approved by hand (${byHand()})`);
  await transition(identifier, { state: 'coding' }, cfg);
  launchIfSlot(identifier, cfg, 'approve');
}

/**
 * Marked released by hand while a stage was still followed: that stage goes into the history
 * as it stood (checks skipped if they were not all done), so the record reads as finished and
 * the pad does not show a release "watching" a stage it left.
 */
export function closedByHand(rel) {
  if (!rel || !rel.stage || rel.phase == null) return rel ?? undefined;
  const { stage, tag = null, deploy = null, checks = [], phase } = rel;
  const entry = { stage, ...(tag ? { tag } : {}), ...(deploy ? { deploy } : {}), checks, ...(phase !== 'done' ? { checksSkipped: true } : {}), byHand: true };
  return { ...rel, phase: null, nextCheckAt: null, history: [...(rel.history ?? []), entry] };
}

export async function cmdAdvance(args) {
  const identifier = args[0];
  const newState = args[1];
  if (!identifier || !newState) throw new Error(`Usage: issue-miner advance <ID> <${STATES.join('|')}>`);
  if (!STATES.includes(newState)) throw new Error(`Invalid state "${newState}". Valid: ${STATES.join(', ')}`);
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  // An agent stage is picked up by `watch` when a slot is free (or now via `start`).
  const launchable = AGENT_STAGES.has(newState);
  // qa-briefing --force: QA runs again on the target the last BLOCKED run used, even if nothing
  // there looks changed (a fix outside what the QA adapter fingerprints, e.g. shared infra).
  const force = args.includes('--force');
  if (force && newState !== 'qa-briefing') throw new Error('--force applies to `advance <ID> qa-briefing` only');
  logEvent(identifier, 'info', `moved by hand: ${lc.state} → ${newState} (${byHand()})${force ? ' — QA forced on the same target' : ''}`);
  await transition(identifier, { state: newState, attention: null, awaitingSlot: launchable, ...(force ? { qaForce: true, qaForceTarget: true } : {}), ...(newState === 'released' ? { release: closedByHand(lc.release) } : {}) }, loadConfig());
  console.log(chalk.dim(`${identifier}: ${lc.state} → ${newState}${launchable ? ' · watch launches it when a slot is free (or run `start`)' : ''}`));
}

/**
 * `steer <ID> "<note>" [--then save|rerun|<state>]`: a note for the issue's agents (every later
 * session reads it), then optionally re-run the current stage or move to another one.
 * `steer <ID>` lists the notes.
 */
export async function cmdSteer(args) {
  const identifier = args[0];
  const usage = `Usage: issue-miner steer <ID> "<note>" [--then save|rerun|<state>]`;
  if (!identifier) throw new Error(usage);
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  const ti = args.indexOf('--then');
  const then = ti >= 0 ? args[ti + 1] : 'save';
  const text = args.slice(1).filter((a, i) => !(ti >= 0 && (i + 1 === ti || i + 1 === ti + 1))).join(' ').trim();
  if (!text) {
    const rows = readSteer(identifier);
    if (!rows.length) console.log(chalk.dim(`${identifier}: no notes yet. ${usage}`));
    for (const r of rows) console.log(`${chalk.dim(r.at.slice(0, 16).replace('T', ' '))} ${r.state ? chalk.dim(`[${r.state}] `) : ''}${r.text}`);
    return;
  }
  if (!then) throw new Error(`--then needs a value: save, rerun or a state (${STATES.join(', ')})`);
  const target = then === 'rerun' ? lc.state : then === 'save' ? null : then;
  if (target && !STATES.includes(target)) throw new Error(`Invalid --then "${then}". Use save, rerun or a state: ${STATES.join(', ')}`);
  if (then === 'rerun' && !AGENT_STAGES.has(lc.state)) throw new Error(`${identifier} is in ${lc.state}, which no agent runs: pick the stage to move to (e.g. --then ${lc.prUrl ? 'pr-fixing' : 'coding'}).`);
  const live = liveSession(identifier);
  if (target && live) throw new Error(`${identifier} has a ${live.stage ?? ''} session running: \`issue-miner steer ${identifier} "<note>"\` saves it for the next session, or \`issue-miner abort ${identifier}\` first.`);
  addSteer(identifier, text, lc.state);
  const short = text.replace(/\s+/g, ' ').slice(0, 140);
  logEvent(identifier, 'info', `note from you (${byHand()}): ${short}${text.length > 140 ? '…' : ''}`);
  if (!target) {
    console.log(chalk.dim(`${identifier}: note saved${live ? ` · the running ${live.stage ?? ''} session does not see it; the next one will` : ' · every later session of this issue reads it'}`));
    return;
  }
  const launchable = AGENT_STAGES.has(target);
  logEvent(identifier, 'info', target === lc.state ? `${lc.state} re-run by hand with your note` : `moved by hand: ${lc.state} → ${target} (with your note)`);
  const cfg = loadConfig();
  // A note that sends the issue back into the self-review loop is new work: it gets the full
  // fix-round budget, not what the earlier loop left (else its first finding hits the cap).
  const loopReset = SELF_REVIEW_LOOP.has(target) ? { fixRound: 0 } : {};
  await transition(identifier, { state: target, attention: null, awaitingSlot: launchable, ...loopReset }, cfg);
  if (!launchable) { console.log(chalk.dim(`${identifier}: ${lc.state} → ${target}`)); return; }
  if (isPaused(identifier)) { console.log(chalk.yellow(`${identifier}: ${target} queued, but the issue is paused — \`issue-miner resume ${identifier}\` lets it run.`)); return; }
  if (launchIfSlot(identifier, cfg, 'steer')) console.log(chalk.dim(`${identifier}: ${target} started with your note`));
}

/** `dismiss <ID>`: you handled what it waited on; clear its "needs you" line, nothing else. */
export async function cmdDismiss(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner dismiss <ID>');
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  if (!lc.attention) { console.log(chalk.dim(`${identifier}: nothing waits on you.`)); return; }
  logEvent(identifier, 'info', `dismissed by hand (${byHand()}): ${String(lc.attention).replace(/\s+/g, ' ').slice(0, 140)}`);
  await transition(identifier, { attention: null }, loadConfig());
  console.log(chalk.dim(`${identifier}: cleared, still ${lc.state}`));
}

export async function cmdPause(args) {
  const identifier = args[0];
  if (!identifier) {
    const paused = listPaused();
    if (!paused.length) { console.log(chalk.dim('No paused issues.')); return; }
    console.log(chalk.bold(`Paused (${paused.length}):`));
    for (const id of paused) console.log(`  ${chalk.yellow(id)}`);
    return;
  }
  setPaused(identifier);
  logEvent(identifier, 'info', 'paused by hand: nothing advances it until `issue-miner resume`');
  console.log(chalk.yellow(`Paused ${identifier}. Auto-advance suppressed until resume.`));
}

export async function cmdResume(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner resume <ID>');
  const ok = clearPaused(identifier);
  if (ok) logEvent(identifier, 'info', 'resumed by hand');
  console.log(ok ? chalk.dim(`Resumed ${identifier}.`) : chalk.yellow(`${identifier} was not paused.`));
}

export async function cmdAbort(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner abort <ID>');
  clearActive(identifier);
  setPaused(identifier);
  await transition(identifier, { state: 'failed', attention: 'aborted by hand' }, loadConfig());
  console.log(chalk.red(`Aborted ${identifier} (state=failed, paused).`));
}

export async function cmdSetPr(args) {
  const identifier = args[0];
  const url = args[1];
  if (!identifier || !url) throw new Error('Usage: issue-miner set-pr <ID> <url> | set-pr <ID> --clear');
  const cfg = loadConfig();
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  // A PR attached by mistake (another issue's PR that mentions this one): forget it.
  if (url === '--clear') {
    if (!lc.prUrl) { console.log(chalk.dim(`${identifier} has no PR.`)); return; }
    upsertLifecycle(identifier, { prUrl: null, prHead: null });
    logEvent(identifier, 'info', `PR ${lc.prUrl} detached by hand (${byHand()})`);
    console.log(`${identifier}: PR ${prLink(lc.prUrl)} detached`);
    return;
  }
  // Recovering a missed PR detection: continue exactly where opening-pr would have.
  const patch = { prUrl: url, attention: null };
  if (lc.state === 'opening-pr') {
    patch.state = afterPrOpened(cfg);
    patch.awaitingSlot = AGENT_STAGES.has(patch.state);
  }
  await transition(identifier, patch, cfg);
  console.log(`${identifier}: PR ${prLink(url)}${patch.state ? chalk.dim(` · ${lc.state} → ${patch.state}${patch.awaitingSlot ? ' · watch launches it when a slot is free (or run `start`)' : ''}`) : ''}`);
}

export async function cmdSkip(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner skip <ID>');
  const queue = loadQueue();
  removeFromQueue(queue, identifier);
  saveQueue(queue);
  console.log(chalk.dim(`Removed ${identifier} from queue.`));
}

/**
 * `issue-miner reset --yes`: forget every in-flight issue (queue, seen, active sessions and
 * lifecycle entries that are not merged / closed). Without --yes it only lists what it would
 * drop. lifecycle.json is backed up first and the drop is logged in the activity feed.
 */
export async function cmdReset(args = []) {
  const lc = loadLifecycle();
  const keep = new Set(['merged', 'released', 'closed', 'aborted']);
  const dropped = Object.entries(lc).filter(([, v]) => !keep.has(v.state));
  const queued = loadQueue().items.length;
  if (!args.includes('--yes')) {
    console.log(chalk.yellow(`reset would forget ${dropped.length} in-flight issue(s), ${queued} queued, and the seen/active state:`));
    for (const [id, v] of dropped) console.log(`  ${id.padEnd(10)} ${v.state.padEnd(18)} ${v.prUrl ?? ''}`);
    console.log(chalk.dim('Issues with an open PR would start over from triage. To drop one issue use `requeue <ID>` or `skip <ID>`.'));
    console.log(chalk.bold('Run `issue-miner reset --yes` to do it.'));
    return;
  }
  const backup = resolvePath(STATE_DIR, `lifecycle.${new Date().toISOString().replace(/[:.]/g, '-')}.bak.json`);
  writeFileSync(backup, JSON.stringify(lc, null, 2));
  saveQueue({ items: [], lastPolledAt: null });
  saveSeen({});
  clearAllActive();
  const { saveLifecycle } = await import('../lifecycle.js');
  saveLifecycle(Object.fromEntries(Object.entries(lc).filter(([, v]) => keep.has(v.state))));
  for (const [id, v] of dropped) logEvent(id, 'attention', `forgotten by \`issue-miner reset\` (was ${v.state}${v.prUrl ? `, ${v.prUrl}` : ''})`);
  logEvent('reset', 'attention', `reset: ${dropped.length} in-flight issue(s) and ${queued} queued dropped; lifecycle backed up to ${backup}`);
  console.log(chalk.dim(`State cleared (kept merged / closed history). ${dropped.length} issue(s) dropped; backup: ${backup}`));
}

/**
 * `route <ID> <dir>`: put a tracked issue in another project by hand, whatever its labels say,
 * and keep it there (a later Linear refresh, e.g. by `start`, no longer re-routes it).
 * `route <ID> --unpin`: follow the labels again (from the next refresh).
 */
export async function cmdRouteIssue(identifier, target) {
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}: \`issue-miner triage ${identifier}\` first.`);
  if (target === '--unpin') {
    if (!lc.routePinned) { console.log(chalk.dim(`${identifier} follows its labels already.`)); return; }
    upsertLifecycle(identifier, { routePinned: null, routePinnedNote: null });
    logEvent(identifier, 'info', `route unpinned (${byHand()}): its labels route it again`);
    console.log(`${identifier}: follows its labels again`);
    return;
  }
  if (listActive().some((a) => a.identifier === identifier)) throw new Error(`${identifier} has a running session (${lc.state}); wait for it or \`issue-miner abort ${identifier}\` first.`);
  const project = projectDirFor(target);
  const patch = { routePinned: true, routePinnedNote: null };
  if (project.rel !== lc.projectRel) {
    if (lc.prUrl) throw new Error(`${identifier} already has a PR (${lc.prUrl}) in ${lc.projectRel}: moving it would orphan the PR.`);
    if (lc.worktreePath) {
      const res = removeIssueWorktree(lc);
      if (!res.ok) throw new Error(`could not remove its worktree (${res.reason}); commit or remove it, then retry.`);
    }
    Object.assign(patch, { projectRel: project.rel, projectAbs: project.abs, workdirRel: null, workdirAbs: null, worktreePath: null, repoTop: null, branch: null });
  }
  upsertLifecycle(identifier, patch);
  logEvent(identifier, 'info', `routed by hand to ${project.rel}${project.rel !== lc.projectRel ? ` (was ${lc.projectRel})` : ''}, pinned (${byHand()})`);
  console.log(`${identifier}: ${project.rel}, pinned${project.rel !== lc.projectRel ? chalk.dim(` (was ${lc.projectRel}; the next stage gets a fresh worktree there)`) : ''}`);
}

export async function cmdRoute(args = []) {
  if (args[0]) {
    if (!args[1]) throw new Error('Usage: issue-miner route [<ID> <dir> | <ID> --unpin]');
    return cmdRouteIssue(args[0].toUpperCase(), args[1]);
  }
  const cfg = loadConfig();
  const client = makeClient(cfg.apiKey);

  const raw = await fetchAllAssignedRaw(client, { teamKey: cfg.teamKey });
  const stateOk = raw.filter((i) =>
    cfg.allowedStateTypes.includes(i.stateType) && !cfg.excludedStateNames.includes(i.stateName),
  );
  const unrouted = stateOk.filter((i) => {
    try { return routeIssue({ labels: i.labels }, cfg) == null; }
    catch { return false; }
  });

  if (!unrouted.length) {
    console.log(chalk.green('All actionable issues are already routable.'));
    return;
  }

  console.log(chalk.bold(`Unrouted issues: ${unrouted.length}\n`));

  const availableLabels = await fetchAvailableLabels(client, cfg.teamKey);
  const mappedLabelChoices = Object.keys(cfg.labelMap).map((name) => ({
    name: `${name}  ${chalk.dim('→ ' + cfg.labelMap[name])}`,
    value: name,
  }));

  const queue = loadQueue();
  const seen = loadSeen();

  for (const issue of unrouted) {
    console.log(chalk.bold(`\n${chalk.green(issue.identifier)}  ${issue.title}`));
    console.log(`  state=${issue.stateName}  labels=[${issue.labels.join(', ') || 'none'}]`);

    const choice = await select({
      message: 'Pick a project label to apply (or skip):',
      choices: [
        ...mappedLabelChoices,
        { name: chalk.dim('— skip this issue —'), value: '__skip__' },
        { name: chalk.dim('— quit —'), value: '__quit__' },
      ],
    });

    if (choice === '__quit__') break;
    if (choice === '__skip__') continue;

    const labelMeta = availableLabels.get(choice)
      ?? [...availableLabels.values()].find((l) => l.name.toLowerCase() === choice.toLowerCase());
    if (!labelMeta) {
      console.log(chalk.red(`Label "${choice}" not found in Linear (team=${cfg.teamKey}). Skipping.`));
      continue;
    }

    const fresh = await fetchIssueByIdentifier(client, issue.identifier);
    if (!fresh) {
      console.log(chalk.red(`Could not refetch ${issue.identifier}.`));
      continue;
    }
    const added = await addLabelToIssue(client, fresh.id, labelMeta.id);
    console.log(added
      ? chalk.green(`  ✓ Applied "${choice}" to ${issue.identifier}.`)
      : chalk.yellow(`  · "${choice}" was already on ${issue.identifier}.`));

    const project = routeIssue({ labels: [...fresh.labels, choice] }, cfg);
    if (!project) {
      console.log(chalk.yellow(`  · Label applied but it is not in labelMap — won't enqueue.`));
      continue;
    }

    enqueueIssue(queue, {
      id: fresh.id,
      identifier: fresh.identifier,
      title: fresh.title,
      description: fresh.description,
      url: fresh.url,
      updatedAt: fresh.updatedAt,
      state: fresh.state,
      projectRel: project.rel,
      projectAbs: project.abs,
      labels: [...fresh.labels, choice],
      enqueuedAt: new Date().toISOString(),
    });
    seen[fresh.id] = { updatedAt: fresh.updatedAt, routed: true, projectRel: project.rel };
    console.log(chalk.cyan(`  → Enqueued to ${project.rel}`));
  }

  saveQueue(queue);
  saveSeen(seen);
  console.log(chalk.bold(`\nQueue size: ${queue.items.length}`));
}

export async function cmdDebug() {
  const cfg = loadConfig();
  const client = makeClient(cfg.apiKey);

  console.log(chalk.bold(`\nConfig:`));
  console.log(`  teamKey: ${chalk.yellow(cfg.teamKey ?? '(none)')}`);
  console.log(`  allowedStateTypes: ${chalk.yellow(JSON.stringify(cfg.allowedStateTypes))}`);
  console.log(`  excludedStateNames: ${chalk.yellow(JSON.stringify(cfg.excludedStateNames))}`);

  if (cfg.teamKey) {
    const states = await fetchTeamStates(client, cfg.teamKey);
    console.log(chalk.bold(`\nWorkflow states in team ${cfg.teamKey}:`));
    for (const s of states) {
      const allowed = cfg.allowedStateTypes.includes(s.type) && !cfg.excludedStateNames.includes(s.name);
      const mark = allowed ? chalk.green('✓') : chalk.red('✗');
      console.log(`  ${mark} ${chalk.cyan(s.name.padEnd(20))} type=${chalk.dim(s.type)}`);
    }
  }

  const raw = await fetchAllAssignedRaw(client, { teamKey: cfg.teamKey });
  console.log(chalk.bold(`\nAll active issues assigned to me (${raw.length}):`));
  const stateOk = [];
  const wouldEnqueue = [];
  const stateOkButNoRoute = [];
  for (const i of raw) {
    const stateAllowed = cfg.allowedStateTypes.includes(i.stateType) && !cfg.excludedStateNames.includes(i.stateName);
    let project = null;
    if (stateAllowed) {
      try { project = routeIssue({ labels: i.labels }, cfg); } catch (err) { project = { error: err.message }; }
    }
    const finalOk = stateAllowed && project && !project.error;
    const mark = finalOk ? chalk.green('✓') : (stateAllowed ? chalk.yellow('~') : chalk.red('✗'));
    const routeInfo = !stateAllowed
      ? ''
      : project?.rel
        ? chalk.dim(`→ ${project.rel}`)
        : project?.error
          ? chalk.red(`route-err: ${project.error}`)
          : chalk.yellow('no-route');
    const labels = i.labels.length ? chalk.dim(`[${i.labels.join(',')}]`) : chalk.dim('[no labels]');
    console.log(`  ${mark} ${chalk.green(i.identifier.padEnd(10))} ${chalk.cyan((i.stateName ?? '?').padEnd(14))} ${labels} ${routeInfo}  ${i.title}`);
    if (stateAllowed) stateOk.push(i);
    if (finalOk) wouldEnqueue.push(i.identifier);
    if (stateAllowed && !finalOk) stateOkButNoRoute.push(i);
  }
  console.log(chalk.bold(`\nState filter pass: ${chalk.cyan(stateOk.length)} | Routing pass: ${chalk.green(wouldEnqueue.length)}`));
  console.log(`Enqueue → ${wouldEnqueue.join(', ') || '(none)'}`);
  if (stateOkButNoRoute.length) {
    console.log(chalk.bold(`\nState OK but unroutable:`));
    for (const i of stateOkButNoRoute) {
      console.log(`  ${chalk.yellow(i.identifier)}  labels=[${i.labels.join(',') || 'none'}]  ${i.title}`);
    }
  }
  console.log('');
}
