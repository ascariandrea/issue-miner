/**
 * Issues issue-miner must not pick up on its own, even when routed:
 *   - a label in `skipLabels` (default `agent:skip`): research, runbooks, broker checks…
 *   - parent issues (they have sub-issues): umbrellas and epics, whose work is in the children.
 * Returns the reason, or null when the issue is fine. `start <ID>` by hand still works.
 */
export function skipReason(issue, cfg) {
  const skip = new Set((cfg.skipLabels ?? ['agent:skip']).map((l) => l.toLowerCase()));
  const hit = (issue.labels ?? []).find((l) => skip.has(String(l).toLowerCase()));
  if (hit) return `label ${hit}`;
  if ((issue.childCount ?? 0) > 0) return `parent issue (${issue.childCount} sub-issue${issue.childCount === 1 ? '' : 's'})`;
  return null;
}

/**
 * A blocker no longer blocks when issue-miner merged it, or when Linear shows it
 * finished: completed / canceled, or a state in `blockers.doneStateNames`
 * (default "To Release": merged, waiting for the deploy).
 */
export function blockerIsCleared({ lifecycleState, linearState }, cfg) {
  if (lifecycleState === 'merged' || lifecycleState === 'done') return true;
  if (!linearState) return false;
  if (linearState.type === 'completed' || linearState.type === 'canceled') return true;
  const names = (cfg.blockers?.doneStateNames ?? ['To Release']).map((n) => n.toLowerCase());
  return names.includes(String(linearState.name ?? '').toLowerCase());
}
