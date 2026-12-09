import { realpathSync } from 'node:fs';

/**
 * Stacked work: an issue blocked by another one whose PR is open and QA-checked does not
 * wait for the merge. It starts on top of the blocker's PR (stacking.enabled):
 *
 *   same repo   — its branch starts from the blocker's PR branch, and its PR targets it;
 *   other repo  — it starts from the default branch, written against the blocker's PR.
 *
 * lc.stackOn = [{ id, prUrl, branch, repoTop, sameRepo, head, base, merged? }]
 *   branch: the blocker's PR branch on origin · head: the blocker head this branch sits on
 *   base:   the blocker PR's own base (where this one goes once the blocker merges)
 */

/** QA verdicts after which a blocker's code can be built on. */
export const STACKABLE_QA = new Set(['PASS', 'PARTIAL', 'SKIPPED']);

/** Finished blocker states: nothing to stack on any more. */
export const MERGED_STATES = new Set(['merged', 'release-waiting', 'release-monitoring', 'released', 'release-failed', 'release-fixing', 'done']);

/**
 * Whether a tracked blocker can be stacked on now: its PR is open, its E2E QA ended with a
 * verdict to build on (or QA is off), and no session or QA is running on it. Else the reason.
 */
export function stackableReason(lc, { qaEnabled = false, running = false } = {}) {
  if (!lc) return 'not tracked by issue-miner';
  if (lc.state !== 'pr-open' || !lc.prUrl) return `${lc.state}${lc.prUrl ? '' : ', no PR yet'}`;
  if (running) return 'pr-open, a session is running on it';
  if (qaEnabled && !STACKABLE_QA.has(lc.qa?.verdict)) return `pr-open, QA ${lc.qa?.verdict ?? 'not run yet'}`;
  return null;
}

/** The blocker's repo is the one `projectAbs` lives in. */
export function sameRepo(blockerLc, projectAbs) {
  if (!blockerLc?.repoTop || !projectAbs) return false;
  // git reports real paths (macOS /var → /private/var): compare those.
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const top = real(blockerLc.repoTop);
  const dir = real(projectAbs);
  return dir === top || dir.startsWith(`${top}/`);
}

/** lc.stackOn entries for an issue starting now on top of these (stackable) blockers. */
export function stackEntries(ids, lifecycle, projectAbs) {
  return ids.map((id) => {
    const b = lifecycle[id];
    return {
      id,
      prUrl: b.prUrl,
      branch: b.pushBranch ?? b.branch,
      repoTop: b.repoTop ?? null,
      sameRepo: sameRepo(b, projectAbs),
      head: null,
      base: b.prBase ?? 'main',
    };
  });
}

/** The same-repo blocker an issue's branch sits on (at most one), still unmerged. */
export function stackParent(lc) {
  return (lc?.stackOn ?? []).find((s) => s.sameRepo && !s.merged) ?? null;
}

/** "stacked on ENG-1 (api#908)" for feeds and the queue. */
export function describeStack(entries, prRef = (u) => u) {
  return entries.map((s) => `${s.id}${s.prUrl ? ` (${prRef(s.prUrl)})` : ''}`).join(', ');
}
