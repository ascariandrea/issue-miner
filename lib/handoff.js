/**
 * Where an issue hands over to a person, for `watch --only … --until` and `wait`: an outcome
 * per issue and one exit code for the caller (a background shell waiting for the exit).
 *
 *   0   finished: merged / released / done (or merged and waiting for a release tag)
 *   10  PR ready for you: pr-open with nothing running and nothing flagged (any QA verdict)
 *   11  needs you: on-hold, failed, release-failed, a plan to approve, a "needs you" flag
 *   12  gave up: PR closed without merging, issue canceled on Linear (aborted)
 *   124 `wait --timeout` ran out          130 Ctrl+C
 * With several issues the most urgent wins: 11, then 10, then 12, then 0.
 */

export const EXIT = { finished: 0, 'pr-ready': 10, 'needs-you': 11, 'gave-up': 12, timeout: 124, interrupted: 130 };
const URGENCY = ['needs-you', 'pr-ready', 'gave-up', 'finished'];

const FINISHED = new Set(['merged', 'released', 'done']);
const GAVE_UP = new Set(['closed', 'aborted']);
const STUCK = new Set(['on-hold', 'failed', 'release-failed']);
// Moving on their own: a QA run / env creation is a process, not a session.
const BACKGROUND = new Set(['qa-running', 'qa-provisioning']);

/**
 * The issue's outcome once it needs no more watching, else null:
 * { kind, state, line }. `busy`: a session of it is running.
 */
export function issueOutcome(id, lc, { busy = false } = {}) {
  if (!lc || busy) return null;
  const s = lc.state;
  const pr = lc.prUrl ? ` ${lc.prUrl}` : '';
  const qa = lc.qa?.verdict ? `, QA ${lc.qa.verdict}` : '';
  if (FINISHED.has(s) || (s === 'release-waiting' && lc.release?.phase === 'tag')) return { kind: 'finished', state: s, line: `${id} finished (${s})${pr}` };
  if (GAVE_UP.has(s)) return { kind: 'gave-up', state: s, line: `${id} ${s === 'aborted' ? 'canceled on Linear' : 'PR closed without merging'} (${s})${pr}` };
  if (STUCK.has(s)) return { kind: 'needs-you', state: s, line: `${id} needs you (${s}${lc.attention ? `: ${lc.attention}` : ''})${pr}` };
  if (lc.awaitingSlot || BACKGROUND.has(s)) return null;
  if (s === 'awaiting-approval') return { kind: 'needs-you', state: s, line: `${id} needs you: plan to approve (\`issue-miner approve ${id}\`)` };
  if (lc.attention) return { kind: 'needs-you', state: s, line: `${id} needs you (${s}${qa}: ${lc.attention})${pr}` };
  if (s === 'pr-open') return { kind: 'pr-ready', state: s, line: `${id} PR ready for your review / merge (pr-open${qa})${pr}` };
  return null;
}

/**
 * Whether watching `id` can stop for `until`: "handoff" (any outcome above), "merged" (only
 * finished or gave-up: a PR waiting for review keeps it going), or a lifecycle state (reached
 * it, or handed off before getting there). Returns the outcome or null.
 */
export function untilReached(id, lc, until = 'handoff', { busy = false } = {}) {
  if (!lc) return null;
  if (until !== 'handoff' && until !== 'merged' && lc.state === until) {
    return { kind: issueOutcome(id, lc)?.kind ?? 'reached', state: lc.state, line: `${id} reached ${until}${lc.prUrl ? ` ${lc.prUrl}` : ''}` };
  }
  const out = issueOutcome(id, lc, { busy });
  if (!out) return null;
  if (until === 'merged' && !['finished', 'gave-up'].includes(out.kind) && !STUCK.has(lc.state)) return null;
  return out;
}

/** One exit code for several outcomes: the most urgent. A reached state with no outcome is 0. */
export function exitCodeFor(outcomes) {
  const kinds = new Set(outcomes.map((o) => o?.kind));
  for (const k of URGENCY) if (kinds.has(k)) return EXIT[k];
  return 0;
}

/** Machine-readable last lines: `RESULT <ID> <kind> state=<state> [pr=…] [qa=…]`. */
export function resultLine(id, lc, outcome) {
  const bits = [`RESULT ${id} ${outcome?.kind ?? 'unknown'}`, `state=${lc?.state ?? 'untracked'}`];
  if (lc?.prUrl) bits.push(`pr=${lc.prUrl}`);
  if (lc?.qa?.verdict) bits.push(`qa=${lc.qa.verdict}`);
  return bits.join(' ');
}
