import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { qaAdapter } from './qa-adapter.js';
import { MERGED_STATES } from './stack.js';
import type { LifecycleRecord } from './types.js';
import type { GitResult } from './worktree.js';

/** removeWorktree's outcome. */
export interface RemoveResult { ok: boolean; skipped?: boolean; dryRun?: boolean; dirty?: boolean; stashed?: boolean; reason?: string }

/** branchMerged's verdict on a local branch. */
export interface BranchState { exists: boolean; merged?: boolean; tip?: string }

/** What cleanupIssue did, what it left (and why), and the lifecycle patch to store. */
export interface CleanupResult { actions: string[]; kept: string[]; patch: Partial<LifecycleRecord> }

/**
 * Cleanup after an issue is finished: its worktree(s), its local branch, its QA env.
 *
 *   - worktree: removed even when dirty; uncommitted changes are stashed first
 *     (`git stash list` in the repo shows them as "issue-miner <ID> leftovers"), so nothing
 *     a session left behind is lost. A QA adapter's local env goes the adapter's way.
 *   - release-fix worktree (<ID>-release-fix): once the release is no longer being fixed.
 *   - local branch: deleted once its PR is merged and the branch tip is the PR's head (or is
 *     on the default branch), so a commit made after the merge is never lost. Closed or
 *     aborted issues keep their branch: it may hold the only copy of the work.
 *   - QA env: only one issue-miner created itself.
 *   - empty <worktrees.root>/<ID> dirs.
 *
 * The remote branch is left to GitHub ("Automatically delete head branches").
 */

/** States whose issue worktree / env can go. */
export { CLEANUP_STATES } from './states.js';
import { CLEANUP_STATES } from './states.js';
const BRANCH_STATES = MERGED_STATES; // the PR was merged
const RELEASE_FIX_BUSY = new Set<string>(['release-failed', 'release-fixing']);

function git(cwd: string, args: string[]): GitResult {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** Remove a plain git worktree, stashing what it holds uncommitted. */
export function removeWorktree(repoTop: string | undefined, path: string | undefined, label: string, { dryRun = false }: { dryRun?: boolean } = {}): RemoveResult {
  if (!repoTop || !path || !existsSync(path)) return { ok: true, skipped: true };
  const dirty = git(path, ['status', '--porcelain']).out;
  if (dryRun) return { ok: true, dryRun: true, dirty: Boolean(dirty) };
  let stashed = false;
  if (dirty) {
    const st = git(path, ['stash', 'push', '--include-untracked', '-m', `issue-miner ${label} leftovers`]);
    if (!st.ok) return { ok: false, reason: `could not stash its uncommitted changes: ${st.err}` };
    stashed = true;
  }
  const rm = git(repoTop, ['worktree', 'remove', '--force', path]);
  if (!rm.ok) return { ok: false, reason: rm.err, stashed };
  return { ok: true, stashed };
}

/**
 * Whether `branch` is safe to delete: nothing on it is missing from the merged PR or the default
 * branch. True when its tip is the PR's head or an ancestor of it (someone pushed after this
 * checkout), is on the default branch, or every file the branch changed has the same content
 * in the PR's head or on the default branch (a rebase or squash rewrote the commits).
 */
export function branchMerged(repoTop: string, branch: string, prHead: string | null | undefined): BranchState {
  const tip = git(repoTop, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!tip.ok) return { exists: false };
  const t = tip.out;
  if (prHead && t === prHead) return { exists: true, merged: true, tip: t };
  const base = git(repoTop, ['rev-parse', '--abbrev-ref', 'origin/HEAD']).out || 'origin/main';
  if (git(repoTop, ['merge-base', '--is-ancestor', t, base]).ok) return { exists: true, merged: true, tip: t };
  const refs = [base];
  if (prHead) {
    if (!git(repoTop, ['cat-file', '-e', `${prHead}^{commit}`]).ok) git(repoTop, ['fetch', '--quiet', 'origin', prHead]);
    if (git(repoTop, ['cat-file', '-e', `${prHead}^{commit}`]).ok) {
      if (git(repoTop, ['merge-base', '--is-ancestor', t, prHead]).ok) return { exists: true, merged: true, tip: t };
      refs.unshift(prHead);
    }
  }
  const mb = git(repoTop, ['merge-base', base, t]);
  if (!mb.ok) return { exists: true, merged: false, tip: t };
  const files = git(repoTop, ['diff', '--name-only', mb.out, t]).out.split('\n').filter(Boolean);
  if (!files.length) return { exists: true, merged: true, tip: t };
  const same = files.every((f) => refs.some((r) => git(repoTop, ['diff', '--quiet', t, r, '--', f]).ok));
  return { exists: true, merged: same, tip: t };
}

function branchCheckedOut(repoTop: string, branch: string): boolean {
  const list = git(repoTop, ['worktree', 'list', '--porcelain']).out;
  return list.split('\n').some((l) => l === `branch refs/heads/${branch}`);
}

function rmEmptyDir(dir: string): boolean {
  try {
    if (existsSync(dir) && !readdirSync(dir).length) { rmdirSync(dir); return true; }
  } catch { /* not empty or gone */ }
  return false;
}

/**
 * Clean up one finished issue. `prHead`: () => the merged PR's head sha (lazy: one gh call,
 * only when a branch is left to judge). Returns { actions: [string], kept: [string], patch }.
 */
export function cleanupIssue(
  identifier: string,
  lc: LifecycleRecord | null | undefined,
  { root, branches = true, prHead = () => null, dryRun = false }: { root?: string; branches?: boolean; prHead?: () => string | null | undefined; dryRun?: boolean } = {},
): CleanupResult {
  const actions: string[] = [];
  const kept: string[] = [];
  const patch: Partial<LifecycleRecord> = {};
  if (!lc || !CLEANUP_STATES.has(lc.state)) return { actions, kept: [`${lc?.state ?? 'untracked'}: not finished`], patch };
  const say = (msg: string) => actions.push(dryRun ? `would ${msg}` : msg);

  // 1. The issue's worktree.
  const owner = lc.externalWorktree?.owner ?? 'external';
  if (lc.externalWorktree && lc.worktreePath && !existsSync(lc.worktreePath)) {
    if (!dryRun) patch.externalWorktree = null; // the tree is gone already
  } else if (lc.externalWorktree) {
    const dirty = lc.worktreePath ? git(lc.worktreePath, ['status', '--porcelain']).out : '';
    if (dryRun) say(`destroy its ${owner} tree${dirty ? ' (uncommitted changes stashed)' : ''}`);
    else {
      if (dirty && lc.worktreePath) git(lc.worktreePath, ['stash', 'push', '--include-untracked', '-m', `issue-miner ${identifier} leftovers`]);
      const res = qaAdapter.releaseWorktree?.(lc);
      if (res?.ok) { say(`destroyed its ${owner} tree${dirty ? ' (uncommitted changes stashed)' : ''}`); patch.externalWorktree = null; }
      else if (res) kept.push(`tree: ${res.reason ?? res.out ?? 'destroy failed'}`);
    }
  }
  if (lc.worktreePath && existsSync(lc.worktreePath) && !(lc.externalWorktree && dryRun)) {
    const res = removeWorktree(lc.repoTop, lc.worktreePath, identifier, { dryRun });
    if (res.ok) say(`remove worktree ${lc.worktreePath}${res.stashed || res.dirty ? ' (uncommitted changes stashed)' : ''}`);
    else kept.push(`worktree ${lc.worktreePath}: ${res.reason}`);
  }

  // 2. The release-fix worktree, once nothing is fixing the release.
  if (root && lc.repoTop && !RELEASE_FIX_BUSY.has(lc.state)) {
    const rf = resolve(root, `${identifier}-release-fix`);
    const path = resolve(rf, lc.repoTop.split('/').pop() ?? '');
    if (existsSync(path)) {
      const res = removeWorktree(lc.repoTop, path, `${identifier} release-fix`, { dryRun });
      if (res.ok) say(`remove release-fix worktree ${path}${res.stashed || res.dirty ? ' (uncommitted changes stashed)' : ''}`);
      else kept.push(`release-fix worktree: ${res.reason}`);
    }
    if (!dryRun) rmEmptyDir(rf);
  }

  // 3. The local branch, once merged.
  if (branches && lc.repoTop && lc.branch && BRANCH_STATES.has(lc.state) && existsSync(lc.repoTop)) {
    let b = branchMerged(lc.repoTop, lc.branch, null);
    if (b.exists && !b.merged) b = branchMerged(lc.repoTop, lc.branch, prHead());
    if (b.exists && b.merged) {
      if (!dryRun && branchCheckedOut(lc.repoTop, lc.branch)) kept.push(`branch ${lc.branch}: checked out in another worktree`);
      else if (dryRun) say(`delete branch ${lc.branch}`);
      else {
        const d = git(lc.repoTop, ['branch', '-D', lc.branch]);
        if (d.ok) say(`delete branch ${lc.branch}${b.tip ? ` (was ${b.tip.slice(0, 9)})` : ''}`);
        else kept.push(`branch ${lc.branch}: ${d.err}`);
      }
    } else if (b.exists) kept.push(`branch ${lc.branch}: has commits that are not in the merged PR`);
  }

  // 4. Our own QA env.
  // Ours: created, or once marked gone though it may still exist (a wrong "gone" must not leak it).
  const ours = lc.qaEnv?.created || (lc.qaEnv?.goneAt && !lc.qaEnv?.deletedAt && qaAdapter.envExists?.(lc.qaEnv) !== false);
  if (ours && lc.qaEnv && qaAdapter.supportsEnvs) {
    if (dryRun) say(`delete QA env ${lc.qaEnv.ns}`);
    else {
      const res = qaAdapter.deleteEnv(lc.qaEnv);
      if (res.ok) { actions.push(`QA env ${lc.qaEnv.ns} deleted`); patch.qaEnv = { ...lc.qaEnv, created: false, deletedAt: new Date().toISOString() }; }
      else kept.push(`QA env ${lc.qaEnv.ns}: ${res.out} — ${qaAdapter.envDeleteHint(lc.qaEnv)}`);
    }
  }

  // 5. Leftover dirs.
  if (!dryRun) {
    if (lc.worktreePath) rmEmptyDir(dirname(lc.worktreePath));
    if (root) rmEmptyDir(resolve(root, identifier));
    if (lc.repoTop && existsSync(lc.repoTop)) git(lc.repoTop, ['worktree', 'prune']);
  }
  return { actions, kept, patch };
}

/** Empty <root>/<dir> folders nothing tracks any more. Returns their names. */
export function sweepEmptyDirs(root: string | null | undefined, { dryRun = false }: { dryRun?: boolean } = {}): string[] {
  if (!root || !existsSync(root)) return [];
  const out: string[] = [];
  for (const d of readdirSync(root)) {
    const p = resolve(root, d);
    try {
      if (readdirSync(p).length) continue;
    } catch { continue; }
    if (dryRun || rmEmptyDir(p)) out.push(d);
  }
  return out;
}
