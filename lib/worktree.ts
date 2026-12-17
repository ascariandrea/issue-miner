import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { WORKSPACE_ROOT } from './config.js';
import { qaAdapter } from './qa-adapter.js';
import type { LifecycleRecord } from './types.js';

/** What a worktree move stores on the lifecycle record. */
export interface WorktreePatch {
  worktreePath: string;
  repoTop: string;
  workdirAbs: string;
  workdirRel: string;
  branch: string;
  pushBranch?: string | null;
}

/** git result: exit 0, trimmed stdout / stderr. */
export interface GitResult { ok: boolean; out: string; err: string }

/**
 * Per-issue git worktrees, so each issue works on its own branch without
 * touching the developer's checkout and several issues can run in the same
 * repo at once.
 *
 *   <worktrees.root>/<ID>/<repo-name>/            ← git worktree of the project's repo
 *   <worktrees.root>/<ID>/<repo-name>/<sub-dir>   ← workdir (e.g. booking/api → api)
 *
 * The leaf dir keeps the repo's own name: some tooling keys off it.
 */

function git(cwd: string, args: string[]): GitResult {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

export function branchFor(identifier: string): string {
  return `feature/${identifier.toLowerCase()}`;
}

/**
 * Create (or reuse) the worktree for an issue. Returns the patch to store on
 * the lifecycle entry: { worktreePath, repoTop, workdirAbs, workdirRel, branch }.
 */
export function ensureIssueWorktree(
  { identifier, projectAbs }: { identifier: string; projectAbs: string },
  { root }: { root: string },
  { base: baseRef = null }: { base?: string | null } = {},
): WorktreePatch {
  const top = git(projectAbs, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`${projectAbs} is not inside a git repo: ${top.err}`);
  const repoTop = top.out;
  // git reports the real path; resolve symlinks (e.g. macOS /var → /private/var) before diffing.
  const sub = relative(repoTop, realpathSync(projectAbs));
  const worktreePath = resolve(root, identifier, basename(repoTop));
  const branch = branchFor(identifier);

  if (!existsSync(worktreePath)) {
    mkdirSync(resolve(root, identifier), { recursive: true });
    git(repoTop, ['fetch', '--quiet', 'origin']);
    const head = git(repoTop, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    // A stacked issue starts from its blocker's PR branch (baseRef), else the default branch.
    const base = baseRef ?? (head.ok ? head.out : 'origin/main');
    const hasBranch = git(repoTop, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
    const add = hasBranch
      ? git(repoTop, ['worktree', 'add', worktreePath, branch])
      : git(repoTop, ['worktree', 'add', '-b', branch, worktreePath, base]);
    if (!add.ok) throw new Error(`git worktree add failed: ${add.err}`);
  }

  const workdirAbs = sub ? join(worktreePath, sub) : worktreePath;
  return {
    worktreePath,
    repoTop,
    workdirAbs,
    workdirRel: relative(WORKSPACE_ROOT, workdirAbs),
    branch,
  };
}

/**
 * Move an issue's worktree onto an existing remote branch (resuming work that
 * was started elsewhere). Drops the fresh triage worktree and its empty
 * feature branch first.
 *
 * When the branch is already checked out somewhere else (e.g. the developer's
 * own checkout), git refuses a second checkout: work on a local alias
 * `issue-miner/<branch>` that pushes to the same remote branch instead.
 *
 * Returns the lifecycle patch: { worktreePath, repoTop, workdirAbs, workdirRel, branch, pushBranch }.
 */
export function adoptBranchWorktree(identifier: string, lc: LifecycleRecord, remoteBranch: string, { root }: { root: string }): WorktreePatch {
  if (!lc.projectAbs) throw new Error(`${identifier} has no project dir`);
  const projectAbs = lc.projectAbs;
  const top = git(projectAbs, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`${projectAbs} is not inside a git repo: ${top.err}`);
  const repoTop = top.out;
  const sub = relative(repoTop, realpathSync(projectAbs));
  const worktreePath = resolve(root, identifier, basename(repoTop));
  const fields = (path: string, branch: string, pushBranch: string | null): WorktreePatch => {
    const workdirAbs = sub ? join(path, sub) : path;
    return { worktreePath: path, repoTop, workdirAbs, workdirRel: relative(WORKSPACE_ROOT, workdirAbs), branch, pushBranch };
  };

  // The issue's own worktree is already on that branch (work not pushed yet, e.g. it stopped in
  // local review): resuming means carrying on there.
  if (lc.branch === remoteBranch && lc.worktreePath && existsSync(lc.worktreePath)) {
    const head = git(lc.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (head.ok && head.out === remoteBranch) return fields(lc.worktreePath, remoteBranch, lc.pushBranch ?? null);
  }

  const fetched = git(repoTop, ['fetch', '--quiet', 'origin', `${remoteBranch}:refs/remotes/origin/${remoteBranch}`]);
  if (!fetched.ok) {
    // Never pushed: a local branch with the work (e.g. its worktree was removed) is resumed as is.
    const local = git(repoTop, ['rev-parse', '--verify', '--quiet', `refs/heads/${remoteBranch}`]);
    if (!local.ok) throw new Error(`branch ${remoteBranch} not found on origin nor locally: ${fetched.err}`);
    if (lc.worktreePath && existsSync(lc.worktreePath)) {
      const rm = git(repoTop, ['worktree', 'remove', lc.worktreePath]);
      if (!rm.ok) throw new Error(`cannot replace worktree ${lc.worktreePath}: ${rm.err}`);
    }
    mkdirSync(dirname(worktreePath), { recursive: true });
    const add = git(repoTop, ['worktree', 'add', worktreePath, remoteBranch]);
    if (!add.ok) throw new Error(`git worktree add ${remoteBranch} failed (checked out elsewhere?): ${add.err}`);
    return fields(worktreePath, remoteBranch, null);
  }

  // Drop the triage worktree and its auto-created branch if it holds no commits.
  if (lc.worktreePath && existsSync(lc.worktreePath)) {
    const rm = git(repoTop, ['worktree', 'remove', lc.worktreePath]);
    if (!rm.ok) throw new Error(`cannot replace worktree ${lc.worktreePath}: ${rm.err}`);
  }
  if (lc.branch && lc.branch !== remoteBranch) {
    const ahead = git(repoTop, ['rev-list', '--count', `origin/HEAD..${lc.branch}`]);
    if (ahead.ok && ahead.out === '0') git(repoTop, ['branch', '-D', lc.branch]);
  }

  mkdirSync(dirname(worktreePath), { recursive: true });
  let branch = remoteBranch;
  let add = git(repoTop, ['worktree', 'add', worktreePath, remoteBranch]);
  if (!add.ok) {
    // Already checked out elsewhere (or a stale local branch): use an alias tracking the remote one.
    branch = `issue-miner/${remoteBranch}`;
    add = git(repoTop, ['worktree', 'add', '-B', branch, worktreePath, `origin/${remoteBranch}`]);
    if (!add.ok) throw new Error(`git worktree add failed: ${add.err}`);
    git(worktreePath, ['branch', `--set-upstream-to=origin/${remoteBranch}`]);
  }

  const workdirAbs = sub ? join(worktreePath, sub) : worktreePath;
  return {
    worktreePath,
    repoTop,
    workdirAbs,
    workdirRel: relative(WORKSPACE_ROOT, workdirAbs),
    branch,
    pushBranch: remoteBranch,
  };
}

/** Remove a merged issue's worktree. Refuses (and reports) when it has local changes. */
/** Commits on the issue's branch that the default branch does not have (0 when unknown). */
export function branchCommitsAhead(lc: Pick<LifecycleRecord, 'repoTop' | 'branch'> | null | undefined): number {
  if (!lc?.repoTop || !lc.branch) return 0;
  const r = git(lc.repoTop, ['rev-list', '--count', `origin/HEAD..${lc.branch}`]);
  return r.ok ? Number(r.out) || 0 : 0;
}

export function removeIssueWorktree(lc: LifecycleRecord): { ok: boolean; skipped?: boolean; reason?: string } {
  // A worktree the QA adapter made (e.g. a local preview env) goes the adapter's way.
  if (lc.externalWorktree) {
    const res = qaAdapter.releaseWorktree?.(lc);
    if (res) return res;
  }
  const { repoTop, worktreePath } = lc;
  if (!repoTop || !worktreePath || !existsSync(worktreePath)) return { ok: true, skipped: true };
  const res = git(repoTop, ['worktree', 'remove', worktreePath]);
  return { ok: res.ok, reason: res.err };
}

/**
 * A fresh worktree for a release fix: `fix/<id>-release` from the latest default branch,
 * at <root>/<ID>-release-fix/<repo>. Reuses it when it already exists.
 * Returns the lifecycle patch: { worktreePath, repoTop, workdirAbs, workdirRel, branch, pushBranch }.
 */
export function releaseFixWorktree(identifier: string, repoTop: string, { root }: { root: string }): WorktreePatch {
  const branch = `fix/${identifier.toLowerCase()}-release`;
  const worktreePath = resolve(root, `${identifier}-release-fix`, basename(repoTop));
  if (!existsSync(worktreePath)) {
    mkdirSync(dirname(worktreePath), { recursive: true });
    git(repoTop, ['fetch', '--quiet', 'origin']);
    const head = git(repoTop, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const base = head.ok ? head.out : 'origin/main';
    const hasBranch = git(repoTop, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
    const add = hasBranch
      ? git(repoTop, ['worktree', 'add', worktreePath, branch])
      : git(repoTop, ['worktree', 'add', '-b', branch, worktreePath, base]);
    if (!add.ok) throw new Error(`git worktree add failed: ${add.err}`);
  }
  return { worktreePath, repoTop, workdirAbs: worktreePath, workdirRel: relative(WORKSPACE_ROOT, worktreePath), branch, pushBranch: null };
}
