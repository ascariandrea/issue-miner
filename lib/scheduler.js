import { loadLifecycle } from './lifecycle.js';
import { listActive } from './active.js';
import { stackableReason, sameRepo } from './stack.js';

/**
 * The issue's Linear project is paused: nothing of it starts. Linear's own
 * `paused` type, or a status named "Paused" (e.g. a custom status of type
 * backlog).
 */
export function isProjectPaused(item) {
  const lp = item?.linearProject;
  return lp?.status === 'paused' || /^paused$/i.test(lp?.statusName ?? '');
}

/**
 * Why each queued item is (or is not) about to start, in launch order:
 *   [{ item, order, status, detail, blockers }]
 *   status: next · waiting-slot · blocked · project-paused · project-busy · usage-hold
 *   blockers: [{ id, state, cleared, stack }] — state: issue-miner's lifecycle state (and QA
 *             verdict) when it tracks the blocker, else the Linear state cached by watch
 *             (item.blockerStates); stack: not finished, but its PR can be built on (stacking)
 *
 * Sort order:
 *   1. Linear priority   (1=urgent first; 0=none last)
 *   2. Linear sortOrder  (lower is higher in board)
 *   3. enqueuedAt        (FIFO tie-breaker)
 *
 * An item waits when its Linear project is paused, a blocker is not finished (merged by
 * issue-miner, or done on Linear: blockerCleared), another session runs in the same
 * project (unless `parallelPerProject`), the usage gate holds (`usageHold`), or every
 * slot (maxConcurrent - active sessions) is taken.
 */
export function explainQueue(items, { maxConcurrent, parallelPerProject = false, blockerCleared = null, usageHold = null, stacking = null }) {
  const lifecycle = loadLifecycle();
  const active = listActive();
  const activeIds = new Set(active.map((a) => a.identifier));
  const activeProjects = new Set(active.map((a) => a.projectRel).filter(Boolean));
  let slots = Math.max(0, maxConcurrent - active.length);

  const rank = (p) => (p === 0 || p == null ? 999 : p);
  const sorted = [...items].sort((a, b) => {
    const dp = rank(a.priority) - rank(b.priority);
    if (dp) return dp;
    const ds = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
    if (ds) return ds;
    return new Date(a.enqueuedAt ?? 0) - new Date(b.enqueuedAt ?? 0);
  });

  return sorted.map((item, i) => {
    // A blocker clears when issue-miner merged it, or (blockerCleared) when Linear shows it
    // finished: work done by hand or by someone else never reaches our lifecycle.
    const blockers = (item.blockedBy ?? []).map((id) => {
      const lc = lifecycle[id];
      const cleared = lc?.state === 'merged' || Boolean(blockerCleared?.(id));
      // Stacking: an open PR whose QA is done can be built on before it merges.
      const stack = !cleared && Boolean(stacking?.enabled) && !stackableReason(lc, { qaEnabled: stacking.qaEnabled, running: activeIds.has(id) });
      const state = lc ? `${lc.state}${lc.qa?.verdict && lc.state === 'pr-open' ? `, QA ${lc.qa.verdict}` : ''}` : item.blockerStates?.[id]?.name ?? null;
      return { id, state, cleared, stack, prUrl: lc?.prUrl ?? null };
    });
    // One branch can sit on one other branch only: two same-repo blockers to stack on wait.
    const sameRepoStacks = blockers.filter((b) => b.stack && sameRepo(lifecycle[b.id], item.projectAbs));
    if (sameRepoStacks.length > 1) for (const b of sameRepoStacks) { b.stack = false; b.state = `${b.state}; can't stack on two branches`; }
    const open = blockers.filter((b) => !b.cleared && !b.stack);
    const out = (status, detail = null) => ({ item, order: i + 1, status, detail, blockers, stack: blockers.filter((b) => b.stack) });
    if (isProjectPaused(item)) return out('project-paused', item.linearProject.name);
    if (open.length) return out('blocked', open.map((b) => b.id).join(', '));
    if (!parallelPerProject && activeProjects.has(item.projectRel)) return out('project-busy', item.projectRel);
    if (usageHold) return out('usage-hold', usageHold);
    if (slots === 0) return out('waiting-slot');
    activeProjects.add(item.projectRel);
    slots -= 1;
    return out('next');
  });
}

/** One-line reason for an explanation, e.g. "blocked by ENG-1820 (In Review)". */
export function describeWhy(e) {
  const blockers = e.blockers.filter((b) => !b.cleared && !b.stack).map((b) => `${b.id}${b.state ? ` (${b.state})` : ''}`).join(', ');
  const stacks = e.stack?.length ? ` · stacks on ${e.stack.map((b) => `${b.id} (${b.state})`).join(', ')}` : '';
  return {
    next: `next: a slot is free${stacks}`,
    'waiting-slot': `waiting for a free slot${stacks}`,
    blocked: `blocked by ${blockers}`,
    'project-paused': `Linear project paused: ${e.detail}`,
    'project-busy': `another session runs in ${e.detail}`,
    'usage-hold': `usage gate: ${e.detail}`,
  }[e.status] ?? e.status;
}

/**
 * Decide which queue items to launch this tick (see explainQueue).
 * Returns { launchable, skipped: [{ item, reason }] } with the reasons watch logs.
 */
export function pickLaunchable(items, opts) {
  const launchable = [];
  const skipped = [];
  for (const e of explainQueue(items, opts)) {
    if (e.status === 'next') {
      // Stacked blockers travel with the item to its first stage (stackEntries).
      e.item.stackIds = e.stack.map((b) => b.id);
      launchable.push(e.item);
    }
    else {
      const reason = e.status === 'blocked' ? `blocked-by:${e.detail.replace(/, /g, ',')}`
        : e.status === 'project-paused' ? `project-paused:${e.detail}`
          : e.status === 'project-busy' ? `project-busy:${e.detail}`
            : 'no-slots'; // waiting-slot, usage-hold
      skipped.push({ item: e.item, reason });
    }
  }
  return { launchable, skipped };
}
