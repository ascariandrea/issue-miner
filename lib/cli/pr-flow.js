import chalk from 'chalk';
import { loadConfig } from '../config.js';
import { listActive, clearPaused, listPaused } from '../active.js';
import { notify } from '../notifier.js';
import { cleanupIssue, sweepEmptyDirs, CLEANUP_STATES } from '../cleanup.js';
import { transition } from '../linear-sync.js';
import { removeIssueWorktree } from '../worktree.js';
import { rebaseTarget, autoRebase, remoteHead, retargetPr, finishRebase } from '../rebase.js';
import { stackParent, MERGED_STATES } from '../stack.js';
import { logEvent } from '../events.js';
import { prRef } from '../links.js';
import { loadLifecycle, getLifecycle, upsertLifecycle } from '../lifecycle.js';
import { prHeadOid } from '../gh.js';
import { launchIfSlot, needsHuman, runHook } from './flow.js';
import { startRelease } from './release-flow.js';

/**
 * Merged or closed PR: if it was the known PR, transition and clean up.
 * Returns 'merged' | 'closed' | null (still open).
 */
export async function reconcilePr(identifier, pr, cfg) {
  if (pr.isMerged) {
    await transition(identifier, { state: 'merged', prUrl: pr.url, attention: null }, cfg);
    notify({ title: `Linear: ${identifier} merged`, message: pr.url });
    await onMerged(identifier, cfg);
    return 'merged';
  }
  if (pr.isClosed) {
    await transition(identifier, { state: 'closed', prUrl: pr.url, attention: null }, cfg);
    logEvent(identifier, 'info', `PR closed without merging: ${pr.url}`);
    await cleanupAfterPr(identifier, cfg);
    return 'closed';
  }
  return null;
}

export async function onMerged(identifier, cfg) {
  await cleanupAfterPr(identifier, cfg);
  await runHook(cfg.hooks?.onMerged, identifier);
  await startRelease(identifier, cfg);
}

/** The PR is finished (merged or closed): drop the issue's worktree(s), merged branch and our QA env. */
export async function cleanupAfterPr(identifier, cfg = loadConfig()) {
  const lc = getLifecycle(identifier);
  if (!lc) return null;
  if (!cfg.cleanup.enabled) {
    // Off: the old minimum, the worktree only when clean.
    if (lc.worktreePath) {
      const res = removeIssueWorktree(lc);
      if (!res.ok) console.log(chalk.yellow(`[worktree] kept ${lc.worktreePath}: ${res.reason}`));
    }
    return null;
  }
  return runCleanup(identifier, lc, cfg);
}

export function runCleanup(identifier, lc, cfg, { dryRun = false } = {}) {
  const res = cleanupIssue(identifier, lc, {
    root: cfg.worktrees.root,
    branches: cfg.cleanup.branches,
    prHead: () => prHeadOid(lc.prUrl),
    dryRun,
  });
  if (!dryRun) {
    if (Object.keys(res.patch).length) upsertLifecycle(identifier, res.patch);
    if (res.actions.length) logEvent(identifier, 'info', `cleanup: ${res.actions.join(' · ')}`);
    // What it keeps is logged once, not on every sweep; re-checked once a day (sweepCleanup).
    const before = new Set(lc.cleanupKept ?? []);
    for (const k of res.kept) if (!before.has(k)) logEvent(identifier, 'info', `cleanup kept ${k}`);
    upsertLifecycle(identifier, { cleanupKept: res.kept.length ? res.kept : null, cleanupAt: new Date().toISOString() });
  }
  return res;
}

/** Clean up every finished issue (or `ids`); empty worktree dirs too. Returns the issues touched. */
export function sweepCleanup(cfg, { ids = null, dryRun = false, quiet = false } = {}) {
  const lifecycle = loadLifecycle();
  const running = new Set(listActive().map((s) => s.identifier));
  const touched = [];
  for (const id of ids ?? Object.keys(lifecycle)) {
    const lc = lifecycle[id];
    if (!lc || running.has(id) || !CLEANUP_STATES.has(lc.state)) continue;
    // Something was kept on purpose (unmerged commits, a dirty tree…): look again once a day.
    if (!ids && lc.cleanupKept?.length && Date.now() - Date.parse(lc.cleanupAt ?? 0) < 24 * 3600_000) continue;
    const res = runCleanup(id, lc, cfg, { dryRun });
    if (!res.actions.length && !res.kept.length) continue;
    touched.push(id);
    if (quiet) continue;
    for (const a of res.actions) console.log(`  ${id}: ${a}`);
    for (const k of res.kept) console.log(chalk.yellow(`  ${id}: kept ${k}`));
  }
  if (!ids) {
    // Pause markers of finished or untracked issues mean nothing any more.
    const FINAL = new Set(['released', 'closed', 'done', 'aborted']); // merged may still be followed to production
    for (const id of listPaused()) {
      const st = lifecycle[id]?.state;
      if (st && !FINAL.has(st)) continue;
      if (!dryRun) clearPaused(id);
      if (!quiet) console.log(chalk.dim(`  ${id}: ${dryRun ? 'would drop' : 'dropped'} its pause marker (${st ?? 'not tracked'})`));
    }
    const dirs = sweepEmptyDirs(cfg.worktrees.root, { dryRun });
    if (dirs.length && !quiet) console.log(chalk.dim(`  ${dryRun ? 'would remove' : 'removed'} ${dirs.length} empty worktree dir(s)`));
  }
  return touched;
}

/**
 * A stacked PR (lc.stackOn) follows the blocker branch it sits on:
 *   blocker got new commits / was rewritten → rebase this PR's own commits onto its new head;
 *   blocker merged → rebase them onto the blocker's base (squash merges leave the old commits
 *                    behind) and retarget this PR there; blocker closed unmerged → needs you.
 * Plain rebases are pushed by issue-miner; conflicts go to a pr-rebasing session.
 * Returns true when something was done.
 */
export async function restack(identifier, pr, cfg) {
  const lc = getLifecycle(identifier);
  const parent = stackParent(lc);
  if (!parent || listActive().some((a) => a.identifier === identifier)) return false;
  const blocker = getLifecycle(parent.id);
  const markParent = (patch) => (getLifecycle(identifier).stackOn ?? []).map((s) => (s.id === parent.id ? { ...s, ...patch } : s));
  if (blocker?.state === 'closed') {
    if (!lc.attention?.includes(`stacked on ${parent.id}`)) await needsHuman(identifier, `stacked on ${parent.id}, whose PR ${prRef(parent.prUrl)} was closed without merging: rebase this one on its base or close it`, cfg);
    return false;
  }
  const target = rebaseTarget(lc, pr);
  if (!target.dir) return false;
  const merged = MERGED_STATES.has(blocker?.state);
  if (merged) {
    const base = parent.base ?? 'main';
    // Already moved off the blocker branch (opened after it merged): nothing left to do.
    if (pr.base && pr.base !== parent.branch) {
      upsertLifecycle(identifier, { stackOn: markParent({ merged: true }) });
      return false;
    }
    if (!parent.head) return false;
    const r = autoRebase({ dir: target.dir, base, remoteBranch: target.remoteBranch, expectHead: pr.headRefOid, upstream: parent.head, noVerify: cfg.rebase.pushNoVerify });
    const rb = { fromHead: pr.headRefOid, base, upstream: parent.head, branch: target.remoteBranch, at: new Date().toISOString(), retarget: base, stackOf: parent.id, ...(r.stashed ? { stashed: r.stashed } : {}) };
    if (r.ok || r.upToDate) {
      const rt = retargetPr(pr.url, base);
      upsertLifecycle(identifier, { stackOn: markParent({ merged: true }), rebase: { ...rb, toHead: r.head ?? pr.headRefOid, how: 'auto' } });
      logEvent(identifier, rt.ok ? 'info' : 'error', `${parent.id} merged: ${prRef(pr.url)} rebased onto ${base} (its commits only) and pushed, ${rt.ok ? `now targets ${base}` : `but retargeting it to ${base} failed: ${rt.out}`}`);
      return true;
    }
    return conflictsOrFlag(identifier, pr, rb, r, cfg, `${parent.id} merged; moving ${prRef(pr.url)} onto ${base}`);
  }
  // Blocker still open: follow its branch when it moved.
  const head = remoteHead(target.dir, parent.branch);
  if (!head) return false;
  if (!parent.head) { upsertLifecycle(identifier, { stackOn: markParent({ head }) }); return false; }
  if (head === parent.head) return false;
  const r = autoRebase({ dir: target.dir, base: parent.branch, remoteBranch: target.remoteBranch, expectHead: pr.headRefOid, upstream: parent.head, noVerify: cfg.rebase.pushNoVerify });
  const rb = { fromHead: pr.headRefOid, base: parent.branch, upstream: parent.head, branch: target.remoteBranch, at: new Date().toISOString(), stackOf: parent.id, stackHead: head, ...(r.stashed ? { stashed: r.stashed } : {}) };
  if (r.ok || r.upToDate) {
    upsertLifecycle(identifier, { stackOn: markParent({ head }), rebase: { ...rb, toHead: r.head ?? pr.headRefOid, how: 'auto' } });
    logEvent(identifier, 'info', `${parent.id}'s branch moved (${parent.head.slice(0, 7)} → ${head.slice(0, 7)}): ${prRef(pr.url)} ${r.ok ? `rebased on it and pushed (${r.head.slice(0, 7)})` : 'already contains it'}`);
    return true;
  }
  return conflictsOrFlag(identifier, pr, rb, r, cfg, `${parent.id}'s branch moved; restacking ${prRef(pr.url)}`);
}

/** After a failed plain rebase: a pr-rebasing session for conflicts, else flag it. */
export async function conflictsOrFlag(identifier, pr, rb, r, cfg, what) {
  if (r.conflict) {
    logEvent(identifier, 'info', `${what}: conflicts in ${r.files.length} file(s) (${r.files.slice(0, 4).join(', ')}) — a session resolves them`);
    await transition(identifier, { state: 'pr-rebasing', rebase: { ...rb, files: r.files }, attention: null }, cfg);
    launchIfSlot(identifier, cfg, 'restack');
    return true;
  }
  await needsHuman(identifier, `${what}: not done — ${r.reason}`, cfg, { rebase: { ...rb, failed: r.reason } });
  return true;
}

/**
 * An open PR GitHub reports as conflicting with its base: rebase it once per PR head.
 * Returns true when something was done (rebased and pushed, a session started, or flagged).
 */
export async function handleConflicts(identifier, pr, cfg, { force = false } = {}) {
  const lc = getLifecycle(identifier);
  if (!lc || listActive().some((a) => a.identifier === identifier)) return false;
  // Tried on this head already (pushed, or flagged for a person): wait for the next push.
  if (!force && lc.rebase?.fromHead === pr.headRefOid) return false;
  const target = rebaseTarget(lc, pr);
  const base = { fromHead: pr.headRefOid, base: target.base, branch: target.remoteBranch, at: new Date().toISOString() };
  if (!target.dir) {
    await needsHuman(identifier, `${prRef(pr.url)} conflicts with ${target.base}, and there is no local worktree to rebase it in`, cfg, { rebase: { ...base, failed: 'no worktree' } });
    return true;
  }
  // The rebase was done but its push refused (e.g. a pre-push hook): push that result again.
  const retryPush = lc.rebase?.fromHead === pr.headRefOid && /^push refused/.test(lc.rebase.failed ?? '');
  const r = retryPush
    ? { ...finishRebase({ dir: target.dir, base: target.base, remoteBranch: target.remoteBranch, expectHead: pr.headRefOid, noVerify: cfg.rebase.pushNoVerify }), stashed: null }
    : autoRebase({ dir: target.dir, base: target.base, remoteBranch: target.remoteBranch, expectHead: pr.headRefOid, noVerify: cfg.rebase.pushNoVerify });
  if (r.stashed) {
    base.stashed = r.stashed;
    logEvent(identifier, 'info', `uncommitted changes in the worktree stashed before rebasing (${r.stashed.files.slice(0, 3).join(', ')}${r.stashed.files.length > 3 ? '…' : ''}): \`git -C ${target.dir} stash list\` → "${r.stashed.message}" (${r.stashed.ref})`);
  }
  if (r.ok) {
    // A flag from an earlier failed rebase is settled now.
    const settled = /was not rebased|no local worktree to rebase/.test(lc.attention ?? '');
    if (settled) await transition(identifier, { attention: null }, cfg);
    upsertLifecycle(identifier, { rebase: { ...(retryPush ? lc.rebase : base), failed: null, toHead: r.head, how: retryPush ? lc.rebase.how ?? 'session' : 'auto' } });
    logEvent(identifier, 'info', retryPush
      ? `${prRef(pr.url)}: the rebase on origin/${target.base} is pushed now (${pr.headRefOid.slice(0, 7)} → ${r.head.slice(0, 7)})`
      : `${prRef(pr.url)} conflicted with ${target.base}: rebased on origin/${target.base} without conflicts and pushed (${pr.headRefOid.slice(0, 7)} → ${r.head.slice(0, 7)})`);
    return true;
  }
  if (r.upToDate) {
    // GitHub's mergeable lags behind a push: nothing to do on this head.
    upsertLifecycle(identifier, { rebase: { ...base, skipped: r.reason } });
    return false;
  }
  if (!r.conflict) {
    await needsHuman(identifier, `${prRef(pr.url)} conflicts with ${target.base} and was not rebased: ${r.reason}`, cfg, { rebase: { ...base, failed: r.reason } });
    return true;
  }
  logEvent(identifier, 'info', `${prRef(pr.url)} conflicts with ${target.base} in ${r.files.length} file(s) (${r.files.slice(0, 4).join(', ')}${r.files.length > 4 ? '…' : ''}): a session resolves them`);
  await transition(identifier, { state: 'pr-rebasing', rebase: { ...base, files: r.files }, attention: null }, cfg);
  launchIfSlot(identifier, cfg, 'rebase');
  return true;
}
