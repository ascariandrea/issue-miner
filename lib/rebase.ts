import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { IssuePr } from './gh.js';
import type { LifecycleRecord } from './types.js';
import type { GitResult } from './worktree.js';

/** Uncommitted changes set aside before a rebase (never re-applied). */
export interface Stash { files: string[]; ref: string; message: string }

/** Where and onto what to rebase (rebaseTarget). `dir` null: the worktree is gone. */
export interface RebaseTarget { dir: string | null; remoteBranch: string | undefined; base: string }

/** What to rebase: the worktree, its base and PR branch on origin, the PR head it must start from. */
export interface RebaseArgs { dir: string; base: string; remoteBranch: string; expectHead: string; noVerify?: boolean }

/**
 * A rebase / push attempt:
 *   { ok: true, head }        rebased (or pushed)
 *   { conflict: true, files } conflicts: aborted, the worktree is back on the PR head
 *   { ok: false, reason }     could not try, or the push was refused
 */
export interface RebaseOutcome {
  ok?: boolean;
  head?: string;
  reason?: string;
  conflict?: true;
  files?: string[];
  upToDate?: true;
  stashed?: Stash | null;
}

/**
 * Keeping an open PR rebased on its base branch when GitHub reports conflicts.
 *
 * issue-miner does the git plumbing and every push itself (`--force-with-lease` on the head
 * it saw), so agent sessions never force-push: a session only resolves conflicts locally.
 */

function git(dir: string, args: string[], env: Record<string, string> = {}): GitResult {
  const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true', ...env } });
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

function rebaseInProgress(dir: string): boolean {
  for (const p of ['rebase-merge', 'rebase-apply']) {
    const r = git(dir, ['rev-parse', '--git-path', p]);
    if (r.ok && existsSync(r.out.startsWith('/') ? r.out : `${dir}/${r.out}`)) return true;
  }
  return false;
}

/** Where to rebase: the issue's worktree, the PR's branch on origin and its base. */
export function rebaseTarget(lc: LifecycleRecord, pr: Pick<IssuePr, 'branch' | 'base'>): RebaseTarget {
  const dir = lc.worktreePath && existsSync(lc.worktreePath) ? lc.worktreePath : null;
  return { dir, remoteBranch: pr.branch ?? lc.pushBranch ?? lc.branch, base: pr.base ?? 'main' };
}

function fetch(dir: string, base: string, remoteBranch: string): GitResult {
  return git(dir, ['fetch', '--quiet', 'origin',
    `+refs/heads/${base}:refs/remotes/origin/${base}`,
    `+refs/heads/${remoteBranch}:refs/remotes/origin/${remoteBranch}`]);
}

/**
 * The worktree is ready for a rebase: no rebase in progress, no uncommitted changes, and its
 * HEAD is the PR head `expectHead` (fast-forwarded to it when only behind). Else { reason }.
 */
function prepare(dir: string, { base, remoteBranch, expectHead }: Omit<RebaseArgs, 'dir' | 'noVerify'>): { ok?: true; reason?: string; stashed?: Stash | null } {
  if (rebaseInProgress(dir)) return { reason: 'a rebase is already in progress in the worktree' };
  const f = fetch(dir, base, remoteBranch);
  if (!f.ok) return { reason: `git fetch failed: ${f.err.split('\n').pop()}` };
  // Uncommitted changes (e.g. files a running tree regenerated): kept in a named stash, not
  // re-applied — whatever they are, the rebased branch is what was pushed.
  let stashed: Stash | null = null;
  const dirty = git(dir, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty.out) {
    const files = git(dir, ['diff', '--name-only', 'HEAD']).out.split('\n').filter(Boolean);
    const msg = `issue-miner: uncommitted before rebasing ${remoteBranch} on ${base} (${new Date().toISOString().slice(0, 16)})`;
    const st = git(dir, ['stash', 'push', '-m', msg]);
    if (!st.ok) return { reason: `the worktree has uncommitted changes and stashing them failed: ${st.err.split('\n').pop()}` };
    stashed = { files, ref: git(dir, ['rev-parse', '--short', 'stash@{0}']).out, message: msg };
  }
  const head = git(dir, ['rev-parse', 'HEAD']).out;
  if (head !== expectHead) {
    // Behind the PR (pushed from elsewhere): catch up. Ahead or diverged: not ours to decide.
    if (git(dir, ['merge-base', '--is-ancestor', head, expectHead]).ok) {
      const ff = git(dir, ['merge', '--ff-only', '--quiet', expectHead]);
      if (!ff.ok) return { reason: `could not fast-forward the worktree to the PR head: ${ff.err.split('\n').pop()}` };
    } else {
      return { reason: `the worktree's ${head.slice(0, 7)} is not the PR head ${expectHead.slice(0, 7)} (unpushed local commits?)` };
    }
  }
  return { ok: true, stashed };
}

/** Why a push failed, in one line: a pre-push hook's own error, else git's. */
export function pushFailure(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const hook = lines.find((l) => /^husky - .*failed|hook.*(failed|declined)/i.test(l));
  if (hook) {
    const why = lines.find((l) => /^×/.test(l))
      ?? lines.find((l) => /^(error|ERR_|Error:)/i.test(l) && !/failed to push some refs/.test(l))
      ?? lines.find((l) => /unsupported|not found|cannot|failed/i.test(l) && l !== hook);
    return `pre-push hook failed${why ? `: ${why.replace(/^×\s*/, '')}` : ` (${hook})`}`;
  }
  if (lines.some((l) => /stale info|rejected/.test(l))) return 'the PR branch moved meanwhile (lease refused): not overwritten';
  return lines.filter((l) => !/failed to push some refs/.test(l)).pop() ?? lines.pop() ?? 'unknown error';
}

/** Push the rebased HEAD over exactly the PR head we started from. */
function push(dir: string, { remoteBranch, expectHead, noVerify = false }: Pick<RebaseArgs, 'remoteBranch' | 'expectHead' | 'noVerify'>): RebaseOutcome {
  const r = git(dir, ['push', '--quiet', ...(noVerify ? ['--no-verify'] : []), `--force-with-lease=refs/heads/${remoteBranch}:${expectHead}`, 'origin', `HEAD:refs/heads/${remoteBranch}`]);
  return r.ok ? { ok: true, head: git(dir, ['rev-parse', 'HEAD']).out } : { ok: false, reason: `push refused: ${pushFailure(r.err)}` };
}

/**
 * Rebase the PR branch on origin/<base> without help. Returns
 *   { ok: true, head }            rebased and pushed
 *   { conflict: true, files }     conflicts: aborted, the worktree is back on the PR head
 *   { ok: false, reason }         could not even try (dirty worktree, unpushed commits…)
 */
export function autoRebase({ dir, base, remoteBranch, expectHead, noVerify = false, upstream = null }: RebaseArgs & { upstream?: string | null }): RebaseOutcome {
  const ready = prepare(dir, { base, remoteBranch, expectHead });
  if (!ready.ok) return { ok: false, reason: ready.reason };
  const stashed = ready.stashed;
  if (git(dir, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']).ok) return { ok: false, reason: `already on top of origin/${base}`, upToDate: true, stashed };
  // upstream: a stacked branch moves only its own commits (those after the blocker head it sat on).
  const r = git(dir, ['rebase', '--quiet', ...(upstream ? ['--onto', `origin/${base}`, upstream] : [`origin/${base}`])]);
  if (!r.ok) {
    const files = git(dir, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
    git(dir, ['rebase', '--abort']);
    return { conflict: true, files, stashed };
  }
  return { ...push(dir, { remoteBranch, expectHead, noVerify }), stashed };
}

/**
 * After a pr-rebasing session: the rebase is finished, nothing is left uncommitted and the
 * branch now contains origin/<base> → push it. A rebase left half-way is aborted.
 */
export function finishRebase({ dir, base, remoteBranch, expectHead, noVerify = false }: RebaseArgs): RebaseOutcome {
  if (rebaseInProgress(dir)) {
    git(dir, ['rebase', '--abort']);
    return { ok: false, reason: 'the session left the rebase unfinished (aborted it; the branch is unchanged)' };
  }
  const dirty = git(dir, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty.out) return { ok: false, reason: `uncommitted changes left in the worktree (${dirty.out.split('\n').length} file(s))` };
  fetch(dir, base, remoteBranch);
  if (!git(dir, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']).ok) return { ok: false, reason: `the branch is still not on top of origin/${base}` };
  if (git(dir, ['rev-parse', 'HEAD']).out === expectHead) return { ok: false, reason: 'nothing was rebased' };
  const marker = addedConflictMarker(dir, `origin/${base}`);
  if (marker) return { ok: false, reason: `conflict markers committed: ${marker}` };
  return push(dir, { remoteBranch, expectHead, noVerify });
}

/**
 * The first conflict marker the branch adds on top of `baseRef` ("file: line"), else null.
 * Only added lines count: markers already on the base branch (left there by someone else) are
 * not this rebase's doing, and must not block every rebase of every PR on that repo.
 */
export function addedConflictMarker(dir: string, baseRef: string): string | null {
  const d = git(dir, ['diff', '-U0', '--no-color', '--no-ext-diff', `${baseRef}...HEAD`]);
  if (!d.ok) return null;
  let file: string | null = null;
  for (const line of d.out.split('\n')) {
    if (line.startsWith('+++ ')) { file = line.replace(/^\+\+\+ (b\/)?/, ''); continue; }
    if (/^\+(<<<<<<<|>>>>>>>)( |$)/.test(line)) return `${file}: ${line.slice(1)}`;
  }
  return null;
}

/** The head of `branch` on origin, fetched now (null when it does not exist any more). */
export function remoteHead(dir: string, branch: string): string | null {
  const f = git(dir, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  if (!f.ok) return null;
  const r = git(dir, ['rev-parse', `origin/${branch}`]);
  return r.ok ? r.out : null;
}

/** Point a PR at another base branch (`gh pr edit --base`). */
export function retargetPr(prUrl: string, base: string): { ok: boolean; out: string } {
  const r = spawnSync('gh', ['pr', 'edit', prUrl, '--base', base], { encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').pop() ?? '' };
}

/**
 * Push the worktree's HEAD to `branch` on origin (no force: a new branch, or one this HEAD
 * builds on). { ok: true } | { ok: false, reason, tail } — tail: the last lines of git's and the
 * pre-push hook's output, for the person who has to fix it.
 */
export function pushBranch(dir: string, branch: string): { ok: true } | { ok: false; reason: string; tail: string } {
  const r = git(dir, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
  if (r.ok) return { ok: true };
  const tail = r.err.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-60).join('\n');
  return { ok: false, reason: pushFailure(r.err), tail };
}

/** Whether origin's `branch` is at the worktree's HEAD (fetched now). */
export function branchPushed(dir: string, branch: string): boolean {
  const remote = remoteHead(dir, branch);
  return Boolean(remote) && remote === git(dir, ['rev-parse', 'HEAD']).out;
}
