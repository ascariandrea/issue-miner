import chalk from 'chalk';
import { spawnSync } from 'node:child_process';
import { WORKSPACE_ROOT } from '../config.js';
import { makeClient, fetchAssignedIssues, fetchIssueByIdentifier, fetchIssueProject, fetchProjectStatuses, fetchIssueStates } from '../linear.js';
import { skipReason, blockerIsCleared } from '../eligibility.js';
import { routeIssue } from '../router.js';
import { listActive, countActive, isPaused, clearPaused, paperclipWaiter, finishingElsewhere } from '../active.js';
import { loadQueue, saveQueue, loadSeen, saveSeen, enqueueIssue, removeFromQueue } from '../queue.js';
import { notify } from '../notifier.js';
import { slotWaiters, yieldTarget, YIELDING_TAGS } from '../slots.js';
import { launchStage, AGENT_STAGES, offSlotStage } from '../stages.js';
import { transition } from '../linear-sync.js';
import { removeIssueWorktree } from '../worktree.js';
import { stackEntries } from '../stack.js';
import { logEvent } from '../events.js';
import { usageGate } from '../usage.js';
import { loadLifecycle, getLifecycle, upsertLifecycle } from '../lifecycle.js';
import { isProjectPaused } from '../scheduler.js';

/** Queue entry for a hydrated Linear issue routed to `project`. */
export function queueEntry(issue, project, { resume = false } = {}) {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    url: issue.url,
    updatedAt: issue.updatedAt,
    state: issue.state,
    projectRel: project.rel,
    projectAbs: project.abs,
    labels: issue.labels,
    linearProject: issue.linearProject ?? null,
    comments: issue.comments ?? [],
    attachments: issue.attachments ?? [],
    priority: issue.priority ?? 0,
    sortOrder: issue.sortOrder ?? 0,
    blockedBy: issue.blockedBy ?? [],
    resume,
    enqueuedAt: new Date().toISOString(),
  };
}

/**
 * Scoped watch (--project / --label): queue matching Todo issues the incremental
 * poll missed (seen before the scope existed), plus Backlog ones only with
 * --include-backlog. Started ones are left to the unfinished-work scan.
 */
export async function enqueueScoped(ids, cfg, { backlog }) {
  const client = makeClient(cfg.apiKey);
  const queue = loadQueue();
  const added = [];
  const skipped = [];
  for (const id of ids) {
    if (getLifecycle(id) || queue.items.some((i) => i.identifier === id)) continue;
    const issue = await fetchIssueByIdentifier(client, id);
    if (!issue) continue;
    if (!(issue.stateType === 'unstarted' || (backlog && issue.stateType === 'backlog'))) continue;
    let project = null;
    try { project = routeIssue(issue, cfg); } catch { /* reported below */ }
    if (!project) { skipped.push(`${id} (no repo label)`); continue; }
    const skip = skipReason(issue, cfg);
    if (skip) { skipped.push(`${id} (${skip})`); continue; }
    const entry = queueEntry(issue, project);
    enqueueIssue(queue, entry);
    added.push(entry);
  }
  if (added.length) saveQueue(queue);
  return { added, skipped };
}

export async function runPoll(cfg) {
  const client = makeClient(cfg.apiKey);
  const seen = loadSeen();
  const queue = loadQueue();

  // A labelMap change can make issues routable that the incremental poll will never fetch
  // again (they did not change on Linear): poll everything once after such a change.
  const labelMapKey = JSON.stringify(Object.entries(cfg.labelMap ?? {}).sort());
  // No stored key yet (first poll with this code) counts as a change: one full poll, then incremental.
  const labelMapChanged = queue.labelMapKey !== labelMapKey;
  const since = queue.lastPolledAt && !labelMapChanged
    ? new Date(new Date(queue.lastPolledAt).getTime() - 60_000).toISOString()
    : null;
  queue.labelMapKey = labelMapKey;

  const issues = await fetchAssignedIssues(client, {
    teamKey: cfg.teamKey,
    since,
    allowedStateTypes: cfg.allowedStateTypes,
    excludedStateNames: cfg.excludedStateNames,
  });

  // Unfinished work (In Progress, In Review…): the incremental poll above never sees an
  // idle issue again, so scan those states in full every scanEveryMin. Recently touched
  // ones are skipped — someone is probably still on them.
  const resumable = [];
  const rs = cfg.resumeStarted;
  const scanDue = rs.enabled && (!queue.lastStartedScanAt
    || Date.now() - new Date(queue.lastStartedScanAt).getTime() >= rs.scanEveryMin * 60_000);
  if (scanDue) {
    const started = await fetchAssignedIssues(client, {
      teamKey: cfg.teamKey,
      allowedStateTypes: ['started'],
      stateNames: rs.stateNames,
    });
    const idleBefore = Date.now() - rs.idleHours * 3600_000;
    for (const issue of started) {
      if (new Date(issue.updatedAt).getTime() > idleBefore) continue;
      resumable.push(issue);
    }
    queue.lastStartedScanAt = new Date().toISOString();
  }

  const newItems = [];
  const unroutable = [];

  for (const issue of [...issues, ...resumable]) {
    const prev = seen[issue.id];
    // Unchanged on Linear: skip, unless it was unroutable (the labelMap may route it now).
    if (prev && prev.updatedAt === issue.updatedAt && prev.routed !== false) continue;
    if (queue.items.some((i) => i.identifier === issue.identifier)) continue;
    // Already in the lifecycle: edits on Linear must not queue it twice (`start <ID>` re-runs it).
    if (getLifecycle(issue.identifier)) continue;

    let project;
    try {
      project = routeIssue(issue, cfg);
    } catch (err) {
      console.error(chalk.yellow(`[poll] ${issue.identifier}: ${err.message}`));
      continue;
    }
    if (!project) {
      unroutable.push({ identifier: issue.identifier, title: issue.title, labels: issue.labels ?? [] });
      seen[issue.id] = { updatedAt: issue.updatedAt, routed: false };
      continue;
    }

    const skip = skipReason(issue, cfg);
    if (skip) {
      unroutable.push({ identifier: issue.identifier, title: issue.title, labels: issue.labels ?? [], reason: skip });
      seen[issue.id] = { updatedAt: issue.updatedAt, routed: false };
      continue;
    }

    // Started elsewhere: triage finds the existing branch / PR and resumes from there.
    const entry = queueEntry(issue, project, { resume: resumable.includes(issue) });
    enqueueIssue(queue, entry);
    seen[issue.id] = { updatedAt: issue.updatedAt, routed: true, projectRel: project.rel };
    newItems.push(entry);
  }

  queue.lastPolledAt = new Date().toISOString();
  saveQueue(queue);
  saveSeen(seen);

  return {
    fetched: issues.length + resumable.length,
    added: newItems.length,
    skippedNoRoute: unroutable.filter((u) => !u.reason).length,
    unroutable,
    queueSize: queue.items.length,
    newItems,
  };
}

/**
 * blockerCleared(id) for the scheduler: a blocker clears when issue-miner merged it, or
 * when Linear shows it finished (done / canceled / blockers.doneStateNames). Only blockers
 * not already merged in our lifecycle are looked up on Linear, once per tick.
 */
/**
 * An untracked issue with a blocker that is not finished goes to the queue instead of starting
 * (the scheduler holds it until the blocker clears). Returns why it was held, or null to start it.
 */
export async function holdIfBlocked(identifier, cfg) {
  const issue = await fetchIssueByIdentifier(makeClient(cfg.apiKey), identifier);
  if (!issue?.blockedBy?.length) return null;
  const cleared = await blockerCheck([issue], cfg);
  const open = issue.blockedBy.filter((b) => !cleared(b));
  if (!open.length) return null;
  const project = routeIssue(issue, cfg);
  if (!project) return null; // triageIssue reports the missing route
  const queue = loadQueue();
  enqueueIssue(queue, queueEntry(issue, project));
  saveQueue(queue);
  const why = `blocked by ${open.map((b) => `${b}${issue.blockerStates?.[b]?.name ? ` (${issue.blockerStates[b].name})` : ''}`).join(', ')}`;
  logEvent(identifier, 'info', `queued, not started: ${why} — starts (triage first) once the blocker is merged or done on Linear`);
  return why;
}

export async function blockerCheck(items, cfg) {
  const lifecycle = loadLifecycle();
  const pending = [...new Set(items.flatMap((i) => i.blockedBy ?? []))]
    .filter((id) => !['merged', 'done'].includes(lifecycle[id]?.state));
  const states = pending.length ? await fetchIssueStates(makeClient(cfg.apiKey), pending).catch(() => new Map()) : new Map();
  // Kept on the queue item, so the TUI and `list` can say what each blocker is waiting on.
  for (const item of items) {
    if (!item.blockedBy?.length) continue;
    item.blockerStates = Object.fromEntries(item.blockedBy.filter((id) => states.has(id)).map((id) => [id, states.get(id)]));
  }
  return (id) => blockerIsCleared({ lifecycleState: lifecycle[id]?.state, linearState: states.get(id) }, cfg);
}

/**
 * Issues assigned to you that no labelMap entry routes, so issue-miner ignores them.
 * Printed by name (with their labels) instead of only counted, with the two ways to fix it.
 */
export function printUnroutable(unroutable, { only } = {}) {
  const list = only ? unroutable.filter((u) => only.has(u.identifier)) : unroutable;
  if (!list.length) return;
  const noRoute = list.filter((u) => !u.reason);
  const skipped = list.filter((u) => u.reason);
  if (noRoute.length) {
    console.log(chalk.yellow(`  ${noRoute.length} assigned issue(s) not routed (no labelMap entry for their labels):`));
    for (const u of noRoute) {
      const labels = u.labels.length ? u.labels.join(', ') : 'no labels';
      console.log(chalk.yellow(`    ${u.identifier}  [${labels}]  ${u.title}`));
    }
    console.log(chalk.dim('    → add the label to labelMap in config.json, or label the issue with `issue-miner route`'));
  }
  if (skipped.length) {
    console.log(chalk.dim(`  ${skipped.length} issue(s) not auto-queued:`));
    for (const u of skipped) console.log(chalk.dim(`    ${u.identifier}  ${u.reason}  ${u.title}`));
  }
}

// Unroutable issues already reported by `watch`, so each one is printed once, not every poll.
export const reportedUnroutable = new Set();

/**
 * First lifecycle state for a newly launched issue: `planning` when the plan
 * gate is on and the issue is not pre-approved via its label, else `coding`.
 */
export function initialState(item, cfg) {
  // Unfinished work always goes through triage: it locates the branch / PR to resume.
  if (cfg.triage.enabled || item.resume) return 'triaging';
  return stateAfterTriage(item, cfg);
}

/** Where an issue goes once triage says "implement": planning (plan gate) or coding. */
export function stateAfterTriage(item, cfg) {
  if (!cfg.planGate.enabled) return 'coding';
  return (item.labels ?? []).includes(cfg.planGate.approvalLabel) ? 'coding' : 'planning';
}

/** Lifecycle fields seeded from a queue entry when an issue is first launched. */
export function seedFromQueueItem(item, cfg) {
  return {
    state: initialState(item, cfg),
    linearId: item.id ?? null,
    title: item.title,
    description: item.description ?? '',
    url: item.url,
    labels: item.labels ?? [],
    linearState: item.state ?? 'Todo',
    comments: item.comments ?? [],
    attachments: item.attachments ?? [],
    projectRel: item.projectRel,
    projectAbs: item.projectAbs,
    linearProject: item.linearProject ?? null,
    priority: item.priority ?? 0,
    sortOrder: item.sortOrder ?? 0,
    blockedBy: item.blockedBy ?? [],
    fixRound: 0,
    qaRound: 0,
    prUrl: null,
    // Blockers whose open PR it starts on top of (stacking, lib/stack.js).
    stackOn: item.stackIds?.length ? stackEntries(item.stackIds, loadLifecycle(), item.projectAbs) : null,
  };
}

/** Launch the agent for the current stage if a concurrency slot is free. */
export function launchIfSlot(identifier, cfg, tag) {
  const gate = usageGate(cfg.usageGate);
  // When it started waiting (kept across retries): the slot line is oldest first.
  const waitPatch = () => ({ awaitingSlot: true, awaitingSince: getLifecycle(identifier)?.awaitingSince ?? new Date().toISOString() });
  if (gate) {
    upsertLifecycle(identifier, waitPatch());
    logEvent(identifier, 'info', `${getLifecycle(identifier)?.state} held: Claude usage ${gate.reason} — starts once it resets (watch), or \`issue-miner start ${identifier}\``);
    console.log(chalk.yellow(`[${tag}] usage gate: ${gate.reason} — ${identifier} waits.`));
    return false;
  }
  const activeNow = countActive();
  const ownState = getLifecycle(identifier)?.state;
  if (activeNow >= cfg.maxConcurrent && !offSlotStage(cfg, ownState)) {
    upsertLifecycle(identifier, waitPatch());
    console.log(chalk.yellow(`[${tag}] concurrency full (${activeNow}/${cfg.maxConcurrent}) — ${identifier} resumes when a slot frees (watch) or via \`issue-miner start ${identifier}\`.`));
    return false;
  }
  // Fair slots: the next stage of an issue already in flight goes behind issues that have
  // waited longer for a slot; the oldest of them takes the slot instead.
  if (cfg.fairSlots && YIELDING_TAGS.has(tag) && !offSlotStage(cfg, ownState)) {
    const target = yieldTarget(identifier, currentSlotWaiters(cfg));
    if (target) {
      upsertLifecycle(identifier, { awaitingSlot: true, awaitingSince: new Date().toISOString() });
      logEvent(identifier, 'info', `${ownState} waits: its slot goes to ${target.id} (${target.state}), waiting since ${target.since ? new Date(target.since).toTimeString().slice(0, 5) : '?'}`);
      console.log(chalk.dim(`[${tag}] ${identifier} yields its slot to ${target.id}, which waited longer.`));
      upsertLifecycle(target.id, { awaitingSlot: false });
      launchIfSlot(target.id, cfg, 'fair-slot');
      return false;
    }
  }
  // A Paperclip waiter of this issue still runs (resumed or reattached): wait for it, quietly.
  const finishing = finishingElsewhere(identifier);
  if (finishing) {
    console.log(chalk.dim(`[${tag}] ${identifier}: its last stage is still finishing (on-exit, pid ${finishing}) — not launching another`));
    return false;
  }
  const waiter = paperclipWaiter(identifier);
  if (waiter) {
    console.log(chalk.dim(`[${tag}] ${identifier}: its Paperclip waiter (pid ${waiter}) still runs — not launching another stage`));
    return false;
  }
  try {
    const info = launchStage(identifier, cfg);
    // Not now (e.g. QA waits for the PR's CI): keep waiting; watch tries again next tick.
    if (info?.deferred) {
      upsertLifecycle(identifier, waitPatch());
      console.log(chalk.dim(`[${tag}] ${identifier}: ${info.deferred}`));
      return false;
    }
    upsertLifecycle(identifier, { awaitingSlot: false, awaitingSince: null });
    if (info?.skipped) {
      console.log(chalk.dim(`[${tag}] ${identifier}: ${info.skipped}`));
      return false;
    }
    console.log(chalk.green(`[${tag}] launched ${getLifecycle(identifier)?.state} session for ${identifier}`));
    return true;
  } catch (err) {
    console.error(chalk.red(`[${tag}] launch failed for ${identifier}: ${err.message}`));
    logEvent(identifier, 'error', `launch failed: ${err.message}`);
    return false;
  }
}

/** Issues waiting for a slot, oldest first (lib/slots.js). */
export function currentSlotWaiters(cfg) {
  return slotWaiters(loadLifecycle(), {
    activeIds: new Set(listActive().map((a) => a.identifier)),
    agentStages: AGENT_STAGES,
    isPaused,
    usesSlot: (state) => !offSlotStage(cfg, state),
  });
}

/** Stop the automation for an issue and ask for a human, on Linear and via notification. */
export async function needsHuman(identifier, reason, cfg, patch = {}) {
  await transition(identifier, { ...patch, attention: reason }, cfg);
  notify({ title: `issue-miner: ${identifier} needs you`, message: reason });
  console.log(chalk.yellow(`[attention] ${identifier}: ${reason}`));
}

/**
 * Refresh the Linear project status of queued issues (one call per distinct
 * project; an entry queued before statuses were recorded is looked up once),
 * so a project paused or resumed after its issues were queued is honoured.
 * Logs each pause / resume once. Saves the queue when something changed.
 */
export async function refreshQueuedProjects(queue, items, cfg) {
  if (!items.length) return;
  const client = makeClient(cfg.apiKey);
  let changed = false;
  for (const item of items.filter((i) => i.linearProject && (!i.linearProject.id || i.linearProject.statusName === undefined))) {
    const info = await fetchIssueProject(client, item.identifier);
    if (info) { item.linearProject = info; changed = true; }
  }
  const ids = items.map((i) => i.linearProject?.id).filter(Boolean);
  const statuses = await fetchProjectStatuses(client, ids);
  for (const item of items) {
    const lp = item.linearProject;
    const cur = lp?.id && statuses.get(lp.id);
    if (!cur || (cur.status === lp.status && cur.statusName === lp.statusName)) continue;
    const wasPaused = isProjectPaused(item);
    Object.assign(lp, cur);
    changed = true;
    if (isProjectPaused(item) && !wasPaused) logEvent(item.identifier, 'info', `held in the queue: project "${lp.name}" is paused`);
    else if (wasPaused && !isProjectPaused(item)) logEvent(item.identifier, 'info', `project "${lp.name}" resumed (${lp.statusName ?? lp.status}): can start`);
  }
  if (changed) saveQueue(queue);
}

/**
 * What a Linear refresh does to an issue's project when its labels route it to `project`:
 * { patch, drop (its worktree), say (an event line) }. Labels that moved it re-route it, unless
 * it was routed by hand (`routePinned`): then it stays, and that is said once per label target.
 */
export function rerouteFor(identifier, lc, project, labels = []) {
  if (!project || !lc || project.rel === lc.projectRel) return { patch: {} };
  // A PR is open in its repo: moving the issue would orphan the PR and drop its worktree.
  if (lc.prUrl) {
    if (lc.routePinnedNote === project.rel) return { patch: {} };
    return {
      patch: { routePinnedNote: project.rel },
      say: `labels route it to ${project.rel}; kept in ${lc.projectRel}, where its PR is open (${lc.prUrl})`,
    };
  }
  if (lc.routePinned) {
    if (lc.routePinnedNote === project.rel) return { patch: {} };
    return {
      patch: { routePinnedNote: project.rel },
      say: `labels route it to ${project.rel}; kept in ${lc.projectRel}, routed by hand (\`issue-miner route ${identifier} --unpin\` to follow the labels)`,
    };
  }
  return {
    drop: true,
    patch: { projectRel: project.rel, projectAbs: project.abs, workdirRel: null, workdirAbs: null, worktreePath: null, repoTop: null, branch: null },
    say: `re-routed ${lc.projectRel} → ${project.rel} (labels: ${labels.join(', ')})`,
  };
}

/** Re-read description, labels, comments and links from Linear into the lifecycle entry. */
export async function refreshIssueContext(identifier, cfg) {
  try {
    const fresh = await fetchIssueByIdentifier(makeClient(cfg.apiKey), identifier);
    if (!fresh) return null;
    const patch = {
      linearId: fresh.id,
      title: fresh.title,
      description: fresh.description,
      url: fresh.url,
      labels: fresh.labels,
      comments: fresh.comments,
      attachments: fresh.attachments,
    };
    // Labels changed the target project (e.g. Bookings → Payments): re-route, and
    // drop the old worktree so the next stage gets one in the right repo.
    const lc = getLifecycle(identifier);
    const project = (() => { try { return routeIssue(fresh, cfg); } catch { return null; } })();
    const change = rerouteFor(identifier, lc, project, fresh.labels);
    if (change.drop && lc.worktreePath) removeIssueWorktree(lc);
    Object.assign(patch, change.patch);
    if (change.say) logEvent(identifier, 'info', change.say);
    upsertLifecycle(identifier, patch);
    return fresh;
  } catch (err) {
    logEvent(identifier, 'error', `could not refresh the issue from Linear: ${err.message}`);
    return null;
  }
}

export async function triageIssue(identifier, cfg) {
  const existing = getLifecycle(identifier);
  if (existing && listActive().some((a) => a.identifier === identifier)) {
    throw new Error(`${identifier} has a running session (${existing.state}); wait for it or \`issue-miner done ${identifier}\` first.`);
  }
  if (!existing) {
    const fresh = await fetchIssueByIdentifier(makeClient(cfg.apiKey), identifier);
    if (!fresh) throw new Error(`Issue ${identifier} not found.`);
    const project = routeIssue(fresh, cfg);
    if (!project) throw new Error(`No project routing for ${identifier} (labels: ${fresh.labels.join(',') || 'none'}).`);
    await transition(identifier, {
      ...seedFromQueueItem({ ...fresh, projectRel: project.rel, projectAbs: project.abs }, cfg),
      state: 'triaging',
    }, cfg);
  } else {
    await refreshIssueContext(identifier, cfg);
    await transition(identifier, { state: 'triaging', attention: null }, cfg);
  }
  clearPaused(identifier);
  const queue = loadQueue();
  removeFromQueue(queue, identifier);
  saveQueue(queue);
  launchIfSlot(identifier, cfg, 'triage');
}

export async function runHook(hook, identifier) {
  if (!hook) return;
  const { spawnSync } = await import('node:child_process');
  console.log(chalk.dim(`[hook] ${hook} ${identifier}`));
  const res = spawnSync(hook, [identifier], {
    stdio: 'inherit',
    shell: true,
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, ISSUE_MINER_ISSUE: identifier },
  });
  if (res.status !== 0) {
    console.error(chalk.yellow(`[hook] exited ${res.status}`));
  }
}

/** The repo key (its checkout dir name, e.g. "my") and PR of an issue id or a PR reference. */
export function missedTarget(ref) {
  const lifecycle = loadLifecycle();
  const id = ref.toUpperCase();
  if (lifecycle[id]) {
    const lc = lifecycle[id];
    const top = lc.repoTop ?? lc.worktreePath;
    return { issue: id, pr: lc.prUrl ?? null, repo: top ? top.split('/').filter(Boolean).pop() : null };
  }
  const m = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(ref) ?? /^([\w.-]+)#(\d+)$/.exec(ref);
  if (!m) return null;
  const [, repo, n] = m;
  const hit = Object.entries(lifecycle).find(([, v]) => new RegExp(`/${repo}/pull/${n}$`).test(v.prUrl ?? ''));
  return { issue: hit?.[0] ?? null, pr: hit?.[1].prUrl ?? `${repo}#${n}`, repo };
}

/** A Linear state that ends the issue → the lifecycle state for it, else null. */
export function linearFinalState(st) {
  if (st?.type === 'completed') return 'done';
  if (st?.type === 'canceled' || st?.type === 'duplicate') return 'aborted';
  return null;
}

/** Queue / lifecycle entries made before the Linear project was stored: fetch it once. */
export async function backfillLinearProjects(cfg) {
  const lifecycle = loadLifecycle();
  const queue = loadQueue();
  const ids = new Set([
    ...Object.entries(lifecycle).filter(([, v]) => v.linearProject === undefined).map(([id]) => id),
    ...queue.items.filter((i) => i.linearProject === undefined).map((i) => i.identifier),
  ]);
  if (!ids.size) return;
  const client = makeClient(cfg.apiKey);
  const found = {};
  for (const id of ids) found[id] = await fetchIssueProject(client, id);
  for (const id of ids) if (lifecycle[id]) upsertLifecycle(id, { linearProject: found[id] });
  const fresh = loadQueue();
  let touched = false;
  for (const item of fresh.items) {
    if (item.linearProject === undefined && ids.has(item.identifier)) { item.linearProject = found[item.identifier]; touched = true; }
  }
  if (touched) saveQueue(fresh);
  console.log(chalk.dim(`Linear project filled in for ${ids.size} issue(s).`));
}

export const RECONCILE_FINAL = new Set(['merged', 'released', 'closed', 'done', 'aborted']);

export const FINISHED_STATES = new Set(['merged', 'released', 'release-failed', 'closed', 'done', 'aborted', 'on-hold', 'failed']);

/** A scoped watch is over when every issue landed somewhere final and nothing of it still runs. */
// Still moving on its own: a QA run / env creation is a process, not a session in listActive().
export const BACKGROUND_STATES = new Set(['qa-running', 'qa-provisioning']);
