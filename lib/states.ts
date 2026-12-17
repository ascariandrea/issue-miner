/**
 * The lifecycle states of an issue and the groups of them the code asks about. One place, so a
 * new state is added to every group it belongs to (or deliberately left out of it).
 */

export const STATES = [
  'triaging', 'planning', 'awaiting-approval',
  'coding', 'reviewing', 'fixing', 'opening-pr',
  'qa-briefing', 'qa-provisioning', 'qa-running', 'qa-fixing',
  'final-reviewing', 'final-fixing',
  'pr-open', 'pr-fixing', 'pr-rebasing', 'merged',
  'release-waiting', 'release-monitoring', 'released', 'release-failed', 'release-fixing',
  'closed', 'done', 'aborted', 'on-hold', 'failed',
] as const;

export type State = (typeof STATES)[number];

export function isState(s: unknown): s is State {
  return typeof s === 'string' && (STATES as readonly string[]).includes(s);
}

/** After the merge: following the change through its deploys (lib/release.js). */
export const RELEASE_STATES: ReadonlySet<State> = new Set(['release-waiting', 'release-monitoring', 'release-failed', 'release-fixing']);

/** The PR is merged (whatever its release is doing): a stacked branch moves to the base. */
export const MERGED_STATES: ReadonlySet<State> = new Set(['merged', 'release-waiting', 'release-monitoring', 'released', 'release-failed', 'release-fixing', 'done']);

/** Finished: its worktrees, merged branch and QA env can go (lib/cleanup.js). */
export const CLEANUP_STATES: ReadonlySet<State> = new Set([...MERGED_STATES, 'closed', 'aborted']);

/**
 * `watch` no longer drives the issue. release-failed is here (it waits for a person, or a
 * release-fixing they start); release-waiting / release-monitoring are not (watch follows them).
 */
export const FINISHED_STATES: ReadonlySet<State> = new Set(['merged', 'released', 'release-failed', 'closed', 'done', 'aborted', 'on-hold', 'failed']);

/** reconcile leaves these alone: the PR's outcome is settled (a release still runs on its own). */
export const RECONCILE_FINAL: ReadonlySet<State> = new Set(['merged', 'released', 'closed', 'done', 'aborted']);

/** Work that runs outside an agent session (a QA run, a QA env being made): no slot held. */
export const BACKGROUND_STATES: ReadonlySet<State> = new Set(['qa-running', 'qa-provisioning']);

/**
 * The town takes the issue off the map. Unlike FINISHED_STATES, release-failed stays on it:
 * it needs a person.
 */
export const END_STATES: ReadonlySet<State> = new Set(['merged', 'released', 'closed', 'done', 'aborted', 'failed', 'on-hold']);

/** The pre-PR self-review loop, whose rounds `fixRound` counts against `maxFixRounds`. */
export const SELF_REVIEW_LOOP: ReadonlySet<State> = new Set(['coding', 'reviewing', 'fixing']);
