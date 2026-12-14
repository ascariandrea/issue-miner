import chalk from 'chalk';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadConfig, WORKSPACE_ROOT } from '../config.js';
import { makeClient, fetchIssueStates } from '../linear.js';
import { listActive, clearActive, isPaused } from '../active.js';
import { loadQueue, saveQueue, dropTracked } from '../queue.js';
import { NO_LINEAR_WRITES } from '../prompt.js';
import { addMissed, readMissed, missedFor, markLearned } from '../missed.js';
import { spawnAgentSession } from '../spawner.js';
import { agentForStage } from '../stages.js';
import { describeRelease } from '../release.js';
import { transition, linearAhead } from '../linear-sync.js';
import { releaseFixWorktree } from '../worktree.js';
import { stackParent, MERGED_STATES } from '../stack.js';
import { logEvent } from '../events.js';
import { mkdirSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { prRef } from '../links.js';
import { loadLifecycle, getLifecycle, upsertLifecycle, listByState, RELEASE_STATES } from '../lifecycle.js';
import { findPrForIssue } from '../gh.js';
import { BACKGROUND_STATES, RECONCILE_FINAL, backfillLinearProjects, launchIfSlot, linearFinalState, missedTarget } from '../cli/flow.js';
import { cleanupAfterPr, handleConflicts, reconcilePr, restack, sweepCleanup } from '../cli/pr-flow.js';
import { checkReleaseNow, followReleaseMonitoring, pollRelease, startRelease } from '../cli/release-flow.js';
import { superviseDrift } from '../cli/supervise.js';
import { truncateText } from '../cli/util.js';

/**
 * `issue-miner cleanup [ID…] [--dry-run]`: worktrees, merged branches and QA envs of finished
 * issues (merged, released, closed, done, aborted). Uncommitted changes are stashed, not lost.
 */
export async function cmdCleanup(args) {
  const cfg = loadConfig();
  const dryRun = args.includes('--dry-run') || args.includes('-n');
  const ids = args.filter((a) => !a.startsWith('-')).map((a) => a.toUpperCase());
  const touched = sweepCleanup(cfg, { ids: ids.length ? ids : null, dryRun });
  console.log(touched.length ? chalk.green(`${dryRun ? 'Would clean' : 'Cleaned'} ${touched.length} issue(s).`) : chalk.dim('Nothing to clean.'));
}

/** `issue-miner supervise [ID…] [--dry-run]`: one supervisor pass by hand (watch runs it every tick). */
export async function cmdSupervise(args) {
  const ids = args.filter((a) => !a.startsWith('-')).map((a) => a.toUpperCase());
  const drift = await superviseDrift(loadConfig(), { inScope: (id) => !ids.length || ids.includes(id), dryRun: args.includes('--dry-run') });
  if (!drift.length) console.log(chalk.dim('Nothing stuck: every running state has its process.'));
}

// States before any PR exists: a PR found for them by search is not adopted automatically.
const PRE_PR_STATES = new Set(['triaging', 'planning', 'awaiting-approval', 'coding', 'reviewing', 'fixing', 'on-hold', 'failed']);

export async function cmdReconcile(args) {
  const cfg = loadConfig();
  const ids = args.filter((a) => !a.startsWith('-'));
  // Stages whose process died without its follow-up, before judging what is running.
  await superviseDrift(cfg, { inScope: (id) => !ids.length || ids.includes(id) });
  const lifecycle = loadLifecycle();
  const sessions = listActive();
  const running = new Set(sessions.map((s) => s.identifier));
  // Untouched: finished issues, and issues something is working on right now.
  const open = (id) => lifecycle[id] && !RECONCILE_FINAL.has(lifecycle[id].state)
    && !running.has(id) && !BACKGROUND_STATES.has(lifecycle[id].state) && !RELEASE_STATES.has(lifecycle[id].state);
  const targets = ids.length ? ids : Object.keys(lifecycle).filter(open);
  let changed = 0;

  // 0. Queue: entries of issues already tracked (stale, see dropTracked) or finished on Linear
  // (Done / Canceled / Duplicate / blockers.doneStateNames) would never start: drop them.
  const queuedIds = loadQueue().items.map((i) => i.identifier).filter((id) => !ids.length || ids.includes(id));
  if (queuedIds.length) {
    const qStates = await fetchIssueStates(makeClient(cfg.apiKey), queuedIds.filter((id) => !getLifecycle(id))).catch(() => new Map());
    const finished = (id) => { const st = qStates.get(id); return st && (st.type === 'duplicate' || linearAhead(st, cfg)); };
    const queue = loadQueue(); // re-read after the Linear round-trip
    for (const item of dropTracked(queue, (id) => queuedIds.includes(id) && Boolean(getLifecycle(id)))) {
      logEvent(item.identifier, 'info', `stale queue entry dropped: already tracked (${getLifecycle(item.identifier).state})`);
      console.log(`  ${item.identifier}: dropped from the queue (already tracked)`);
      changed += 1;
    }
    for (const item of dropTracked(queue, (id) => queuedIds.includes(id) && finished(id))) {
      const st = qStates.get(item.identifier);
      logEvent(item.identifier, 'info', `dropped from the queue: ${st.name} in Linear`);
      console.log(`  ${item.identifier}: dropped from the queue (${st.name} in Linear)`);
      changed += 1;
    }
    saveQueue(queue);
  }

  // 1. GitHub: the PR of each issue that has (or may have) one was merged or closed.
  for (const id of targets) {
    const lc = lifecycle[id];
    if (!lc) { console.log(chalk.yellow(`  ${id}: not tracked`)); continue; }
    if (!ids.length && !lc.prUrl && !['pr-open', 'pr-fixing'].includes(lc.state)) continue;
    const pr = findPrForIssue(id);
    if (!pr) { console.log(chalk.dim(`  ${id}: no PR found`)); continue; }
    // Never got as far as a PR (triage, plan, on hold…) and none is known: a search hit is not
    // proof enough to call it merged or closed. A person adopts it with set-pr.
    if (!lc.prUrl && PRE_PR_STATES.has(lc.state)) {
      console.log(chalk.yellow(`  ${id}: ${lc.state}, and ${prRef(pr.url)} (${pr.state.toLowerCase()}) looks like its PR — \`issue-miner set-pr ${id} ${pr.url}\` if it is`));
      continue;
    }
    // Already merged or past it (following the release, released, done): a merged PR changes
    // nothing, and moving it back to "merged" would restart the release tracking.
    if (pr.isMerged && MERGED_STATES.has(lc.state)) {
      if (!lc.prUrl) upsertLifecycle(id, { prUrl: pr.url });
      console.log(chalk.dim(`  ${id}: ${lc.state}, PR merged  ${prRef(pr.url)}`));
      continue;
    }
    const outcome = await reconcilePr(id, pr, cfg);
    if (outcome) {
      changed += 1;
      console.log(`  ${id}: ${lc.state} → ${outcome}  ${pr.url}`);
    } else if (pr.url !== lc.prUrl) {
      upsertLifecycle(id, { prUrl: pr.url });
      logEvent(id, 'info', `PR is now ${pr.url}${lc.prUrl ? ` (was ${lc.prUrl})` : ''}`);
      changed += 1;
      console.log(`  ${id}: PR → ${pr.url}${lc.prUrl ? ` (was ${prRef(lc.prUrl)})` : ''}`);
    } else {
      console.log(chalk.dim(`  ${id}: ${lc.state}, PR ${pr.state.toLowerCase()}  ${prRef(pr.url)}`));
    }
  }

  // 2. Linear: issues finished there (Done / Canceled) without a merged PR here. Issues with a
  // running session are checked too: a canceled one must not keep working.
  const busy = ids.length ? [] : [...running].filter((id) => lifecycle[id] && !RECONCILE_FINAL.has(lifecycle[id].state) && !targets.includes(id));
  const stillOpen = [...targets, ...busy].filter((id) => getLifecycle(id) && !RECONCILE_FINAL.has(getLifecycle(id).state));
  const states = stillOpen.length ? await fetchIssueStates(makeClient(cfg.apiKey), stillOpen).catch(() => new Map()) : new Map();
  for (const id of stillOpen) {
    const lc = getLifecycle(id);
    const st = states.get(id);
    if (!st) continue;
    if (st.name !== lc.linearState) upsertLifecycle(id, { linearState: st.name });
    const to = linearFinalState(st);
    if (!to) continue;
    // Done on Linear while a session works on it: let the session finish, it may still matter.
    if (running.has(id) && to !== 'aborted') continue;
    if (running.has(id)) {
      const s = sessions.find((a) => a.identifier === id);
      try { if (s?.pid) process.kill(s.pid, 'SIGTERM'); } catch { /* already gone */ }
      clearActive(id);
      logEvent(id, 'info', `${st.name} in Linear: stopped its ${lc.state} session${s?.pid ? ` (pid ${s.pid})` : ''}`);
    }
    await transition(id, { state: to, attention: null }, cfg);
    logEvent(id, 'info', `${st.name} in Linear: ${lc.state} → ${to}`);
    await cleanupAfterPr(id, cfg);
    changed += 1;
    console.log(`  ${id}: ${lc.state} → ${to}  (${st.name} in Linear)`);
  }
  // 3. Releases: deploys and release tags that happened while no watcher followed the issue.
  if (cfg.release.enabled) {
    // Monitoring checks nobody ran (usage gate, full slot, no watch): run or skip them.
    for (const id of (ids.length ? ids : Object.keys(lifecycle)).filter((i) => lifecycle[i]?.state === 'release-monitoring' && !running.has(i))) {
      const res = await followReleaseMonitoring(id, cfg);
      if (!res) continue;
      changed += 1;
      const after = getLifecycle(id);
      console.log(`  ${id}: check ${res} · ${after.state} · ${describeRelease(after.release, cfg)}`);
      if (after.state === 'release-waiting') lifecycle[id] = after; // on to the next stage's catch-up
    }
    // Only issues already waiting when reconcile started: one merged just now has nothing to catch up.
    const releasing = (ids.length ? ids : Object.keys(lifecycle))
      .filter((id) => lifecycle[id]?.state === 'release-waiting' && getLifecycle(id)?.state === 'release-waiting' && !running.has(id) && (ids.length || !isPaused(id)));
    for (const id of releasing) {
      const before = getLifecycle(id);
      // One stage per poll: staging passed → production's tag → its deploy, so poll until it stops moving.
      for (let i = 0, key = null; i < 2 * cfg.release.stages.length + 1; i += 1) {
        const lc = getLifecycle(id);
        const k = `${lc.state}|${lc.release?.stage}|${lc.release?.phase}`;
        if (lc.state !== 'release-waiting' || k === key) break;
        key = k;
        await pollRelease(id, cfg, { force: true, catchUp: true });
      }
      const after = getLifecycle(id);
      if (after.state !== before.state || after.release?.stage !== before.release?.stage || after.release?.phase !== before.release?.phase) {
        changed += 1;
        console.log(`  ${id}: ${after.state} · ${describeRelease(after.release, cfg)}`);
      } else if (after.release?.lastError) {
        console.log(chalk.yellow(`  ${id}: ${after.state} · ${after.release.lastError}`));
      }
    }
  }
  if (!ids.length && running.size) {
    const skipped = [...running].filter((id) => getLifecycle(id) && !RECONCILE_FINAL.has(getLifecycle(id).state));
    if (skipped.length) console.log(chalk.dim(`  left alone, a session is running: ${skipped.join(', ')}`));
  }
  // 4. Cleanup: worktrees, merged branches and QA envs finished issues left behind.
  if (cfg.cleanup.enabled) {
    const cleaned = sweepCleanup(cfg, { ids: ids.length ? ids : null });
    if (cleaned.length) console.log(chalk.dim(`  cleaned up ${cleaned.length} finished issue(s)`));
  }
  console.log(changed ? chalk.green(`${changed} updated.`) : chalk.dim('Nothing to update.'));
  await backfillLinearProjects(cfg);
}

/**
 * `issue-miner release-fix <ID>`: a regression was flagged after a deploy (release-failed):
 * start a session that drafts a revert or forward-fix PR in a fresh worktree.
 */
export async function cmdReleaseFix(args) {
  const identifier = args[0]?.toUpperCase();
  if (!identifier) throw new Error('Usage: issue-miner release-fix <ID>');
  const cfg = loadConfig();
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`${identifier} is not tracked.`);
  if (lc.state !== 'release-failed') throw new Error(`${identifier} is ${lc.state}: release-fix is for a release-failed issue.`);
  if (listActive().some((a) => a.identifier === identifier)) throw new Error(`${identifier} has a running session; wait for it.`);
  const dir = [lc.repoTop, lc.projectAbs].find((d) => d && existsSync(d));
  if (!dir) throw new Error(`no local checkout of ${lc.release?.repo ?? lc.projectRel} to work in`);
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) throw new Error(`${dir} is not a git checkout`);
  const wt = releaseFixWorktree(identifier, top.stdout.trim(), cfg.worktrees);
  await transition(identifier, { ...wt, state: 'release-fixing', attention: null }, cfg);
  logEvent(identifier, 'info', `drafting a revert/fix PR for the ${lc.release?.stage ?? 'release'} regression on ${wt.branch} (${wt.workdirRel})`);
  const launched = launchIfSlot(identifier, cfg, 'release-fix');
  console.log(launched ? chalk.green(`${identifier}: release-fixing started on ${wt.branch}.`) : chalk.yellow(`${identifier}: release-fixing waits for a slot (watch starts it).`));
}

/** `issue-miner rebase <ID>`: rebase an open PR on its base now, conflicts or not reported yet. */
export async function cmdRebase(args) {
  const identifier = args[0]?.toUpperCase();
  if (!identifier) throw new Error('Usage: issue-miner rebase <ID>');
  const cfg = loadConfig();
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`${identifier} is not tracked.`);
  if (lc.state !== 'pr-open') throw new Error(`${identifier} is ${lc.state}: rebase works on a pr-open issue.`);
  const pr = findPrForIssue(identifier);
  if (!pr || pr.state !== 'OPEN') throw new Error(`${identifier} has no open PR.`);
  const done = (stackParent(lc) && await restack(identifier, pr, cfg)) || await handleConflicts(identifier, pr, cfg, { force: true });
  const now = getLifecycle(identifier);
  console.log(done ? `${identifier}: ${now.state}${now.rebase?.toHead ? ` · rebased and pushed ${now.rebase.toHead.slice(0, 7)}` : ''}${now.attention ? chalk.yellow(` · ${now.attention}`) : ''}`
    : chalk.dim(`${identifier}: ${now.rebase?.skipped ?? 'nothing to rebase'}`));
}

/** `issue-miner release-poll [ID…]`: check merged issues' deploys and releases now (watch does it every tick). */
export async function cmdReleasePoll(args) {
  const cfg = loadConfig();
  if (!cfg.release.enabled) throw new Error('release tracking is off (config release.enabled).');
  const ids = args.filter((a) => !a.startsWith('-')).map((a) => a.toUpperCase());
  const targets = ids.length ? ids : [...listByState('release-waiting'), ...listByState('release-monitoring')].map((i) => i.identifier);
  if (!targets.length) { console.log(chalk.dim('No issue is waiting on a deploy or a release.')); return; }
  for (const id of targets) {
    let before = getLifecycle(id);
    // Named explicitly and merged before release tracking was on: start following it now.
    if (before?.state === 'merged' && ids.includes(id)) {
      if (!await startRelease(id, cfg)) { console.log(chalk.yellow(`  ${id}: merged, but release tracking does not apply (repo not in release.repos, or the PR is not merged)`)); continue; }
      before = getLifecycle(id);
    }
    if (before?.state === 'release-monitoring') {
      const res = await followReleaseMonitoring(id, cfg);
      const after = getLifecycle(id);
      console.log(`  ${id}: ${res ? `${res} · ` : ''}${after.state} · ${describeRelease(after.release, cfg)}`);
      if (after.state !== 'release-waiting') continue;
    } else if (before?.state !== 'release-waiting') { console.log(chalk.dim(`  ${id}: ${before?.state ?? 'not tracked'}`)); continue; }
    await pollRelease(id, cfg, { force: true });
    const after = getLifecycle(id);
    const err = after.release?.lastError ? chalk.red(` (${after.release.lastError})`) : '';
    console.log(`  ${id}: ${after.state} · ${describeRelease(after.release, cfg)}${err}`);
  }
}

/** `issue-miner release-check <ID…>`: run a release check of each issue's deploy now (lib/cli/release-flow.js checkReleaseNow). */
export async function cmdReleaseCheck(args) {
  const cfg = loadConfig();
  if (!cfg.release.enabled) throw new Error('release tracking is off (config release.enabled).');
  const ids = args.filter((a) => !a.startsWith('-')).map((a) => a.toUpperCase());
  if (!ids.length) throw new Error('Usage: issue-miner release-check <ID…>');
  let failed = 0;
  for (const id of ids) {
    try { console.log(`  ${(await checkReleaseNow(id, cfg)).said}`); } catch (err) { failed += 1; console.log(chalk.yellow(`  ${err.message}`)); }
  }
  if (failed === ids.length) process.exitCode = 1;
}

/**
 * `issue-miner missed <ID|PR> "<finding>"`: record a problem you still found on an
 * issue-miner PR after its reviews. It goes into the repo's coding and review prompts at once;
 * `issue-miner learn <repo>` turns the misses into rules in the repo. No text: list them.
 */
export async function cmdMissed(args) {
  const [ref, ...rest] = args.filter((a) => !a.startsWith('-'));
  const text = rest.join(' ').trim();
  if (!ref || !text) {
    const rows = readMissed().filter((r) => !ref || r.repo === ref || r.issue === ref?.toUpperCase());
    if (!rows.length) { console.log(chalk.dim('No missed findings recorded. `issue-miner missed <ID|PR> "<what you found>"` records one.')); return; }
    for (const r of rows) console.log(`${chalk.dim(r.at.slice(0, 10))} ${chalk.yellow((r.repo ?? '?').padEnd(10))} ${(r.issue ?? '').padEnd(10)} ${r.learnedAt ? chalk.green('learned ') : chalk.red('new     ')} ${r.text}`);
    return;
  }
  const t = missedTarget(ref);
  if (!t?.repo) throw new Error(`Cannot tell the repo of "${ref}": give an issue id issue-miner tracks, a PR URL or <repo>#<n>.`);
  addMissed({ repo: t.repo, issue: t.issue, pr: t.pr, text });
  if (t.issue) logEvent(t.issue, 'info', `missed finding recorded: ${truncateText(text, 160)}`);
  const open = missedFor(t.repo, { unlearnedOnly: true, limit: 999 }).length;
  console.log(`Recorded for ${t.repo}${t.issue ? ` (${t.issue})` : ''}. ${open} not yet turned into rules — \`issue-miner learn ${t.repo}\` drafts a PR with them.`);
}

/**
 * `issue-miner learn <repo>`: a headless session turns the repo's new missed findings into rules
 * where its reviews and coding agents read them (review skill checklists, reviewer agents,
 * AGENTS.md / CLAUDE.md) in a fresh worktree, and opens a draft PR on the repo.
 */
export async function cmdLearn(args) {
  const cfg = loadConfig();
  const repo = args.find((a) => !a.startsWith('-'));
  if (!repo) throw new Error('Usage: issue-miner learn <repo> [--dry-run]   (repo = its checkout dir, e.g. my)');
  const rows = missedFor(repo, { unlearnedOnly: true, limit: 999 }).reverse();
  if (!rows.length) { console.log(chalk.dim(`No new missed findings for ${repo}.`)); return; }
  const top = Object.values(loadLifecycle()).map((v) => v.repoTop).find((p) => p && p.split('/').pop() === repo) ?? resolvePath(WORKSPACE_ROOT, repo);
  if (!existsSync(resolvePath(top, '.git'))) throw new Error(`${top} is not a git checkout of ${repo}.`);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const branch = `chore/review-rules-${stamp}`;
  const path = resolvePath(cfg.worktrees.root, `learn-${repo}-${stamp}`, repo);
  const prompt = [
    `Repo: ${repo} (this worktree, branch ${branch}, from origin/HEAD). ${NO_LINEAR_WRITES}`,
    `issue-miner's agents implement and review Linear issues in this repo. After their reviews, a developer still found these problems on their PRs:`,
    ...rows.map((r) => `- ${r.text}${r.pr ? ` (${r.pr}${r.issue ? `, ${r.issue}` : ''})` : ''}`),
    '',
    `Turn each kind of miss into a rule where the agents will apply it next time, so it is caught while coding or by the review:`,
    `- a check in the review skill checklist that should have caught it (\`.claude/skills/*-review/SKILL.md\`), or in the reviewer agent that owns the area (\`.claude/agents/*\`);`,
    `- or, for a coding convention, the AGENTS.md / CLAUDE.md of the directory it is about.`,
    `Read those files first. Extend an existing item rather than adding a near-duplicate, keep each rule one or two lines in the file's own style, and state the rule in general terms (not the one PR). Skip a miss that is a one-off or already covered, and say why.`,
    `Then commit on ${branch}, push it, and open a DRAFT PR following the repo's PR conventions (its own PR skill if it has one, pre-approved: no confirmation steps), listing which miss became which rule. Print the PR URL as the last line. Do not touch any other branch or checkout.`,
  ].join('\n');
  if (args.includes('--dry-run')) { console.log(prompt); return; }
  mkdirSync(dirname(path), { recursive: true });
  spawnSync('git', ['-C', top, 'fetch', '--quiet', 'origin'], { encoding: 'utf8' });
  const head = spawnSync('git', ['-C', top, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8' }).stdout.trim() || 'origin/main';
  const add = spawnSync('git', ['-C', top, 'worktree', 'add', '-b', branch, path, head], { encoding: 'utf8' });
  if (add.status !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
  const id = `learn-${repo}-${stamp}`;
  const info = spawnAgentSession({ cwd: path, prompt, terminalApp: 'headless', agent: agentForStage(cfg, 'learning'), identifier: id });
  markLearned(rows.map((r) => r.at), { learnedAt: new Date().toISOString(), learnBranch: branch });
  console.log(`Learning session started for ${repo} (${rows.length} miss${rows.length === 1 ? '' : 'es'}) in ${path} — \`issue-miner logs ${id} -f\`; it opens a draft PR on ${branch}.${info?.pid ? ` pid ${info.pid}` : ''}`);
}
