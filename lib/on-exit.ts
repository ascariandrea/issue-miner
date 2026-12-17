import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import chalk from 'chalk';
import { logEvent } from './events.js';
import { readReview, writeReview, clearReview, reviewBlocks, fixableIssues, humanIssues } from './reviews.js';
import { missingSkills } from './review-skills.js';
import { touchedGeneratedFiles, generatedFindings, defaultBase } from './generated.js';
import { stackContext } from './stages.js';
import { checkTime, readReleaseCheck, clearReleaseCheck, releaseFixPath, CHECK_VERDICTS, pastChecksWindow } from './release.js';
import { clearQaBrief } from './qa.js';
import { qaAdapter } from './qa-adapter.js';
import { finishRebase, retargetPr, pushBranch, branchPushed } from './rebase.js';
import { adoptBranchWorktree } from './worktree.js';
import { readTriage, clearTriage, describeTriage, resumeProblem, RESUME_STAGES } from './triage.js';
import { latestLog, sessionResultText } from './session-log.js';
import { findPrForIssue, prUrlsIn, prHeadOid } from './gh.js';
import { prRef } from './links.js';
import { gateChecks } from './checks.js';
import { notify } from './notifier.js';
import type { Config, LifecyclePatch, LifecycleRecord, RebaseRecord, ReleaseCheck, ReleaseRecord, State } from './types.js';

/** A finding of a review file (state/reviews/<ID>.json). */
interface ReviewIssue { severity?: string; file?: string; line?: number; problem?: string; suggestion?: string; needsHuman?: boolean }
/** A review file (lib/reviews.js). */
interface Review { summary?: string; hasIssues?: boolean; severity?: string; issues?: ReviewIssue[]; [more: string]: unknown }

const reviewOf = (identifier: string) => readReview(identifier) as Review | null;
const fixableOf = (review: Review | null) => fixableIssues(review) as ReviewIssue[];
const humanOf = (review: Review | null) => humanIssues(review) as ReviewIssue[];
const skillsMissed = (required: string[] | undefined, identifier: string) => missingSkills(required, latestLog(identifier)) as string[];

/** One move a stage may make: its target and when (TRANSITIONS). */
export interface Transition { to: State; when: string }

/**
 * The watch-level helpers a handler calls (lib/cli/*.js): passed in by `on-exit` so this
 * module does not import the CLI.
 */
export interface ExitDeps {
  needsHuman: (identifier: string, reason: string, cfg: Config, patch?: LifecyclePatch) => Promise<unknown>;
  startQa: (identifier: string, lc: LifecycleRecord, cfg: Config) => (LifecyclePatch & { state: State; abort?: undefined }) | { abort: string };
  redeployQa: (identifier: string, lc: LifecycleRecord, cfg: Config) => LifecyclePatch | null;
  readyAfterQa: (identifier: string, prUrl: string | null | undefined, cfg: Config, why: string) => unknown;
  releaseStagePassed: (rel: ReleaseRecord, cfg: Config) => { release: ReleaseRecord; state: State };
  stateAfterTriage: (item: LifecycleRecord, cfg: Config) => State;
  afterPrOpened: (cfg: Config) => State;
  truncateText: (str: string | undefined, n: number) => string;
}

/** What a stage's handler gets: the issue, the patch it fills, the default next state. */
export interface ExitContext {
  identifier: string;
  lc: LifecycleRecord;
  cfg: Config;
  patch: LifecyclePatch;
  fixRound: number;
  next: State;
  deps: ExitDeps;
}

/** The next state (relaunch: the same stage once more), or stop: the handler already handed the issue over. */
export type ExitResult = { next: State; relaunch?: boolean; stop?: undefined } | { stop: true };

export type ExitHandler = (ctx: ExitContext) => Promise<ExitResult>;

/**
 * What happens when an agent stage's session exits cleanly (`issue-miner on-exit`): the
 * stage's handler reads what the session left (review findings, triage verdict, QA brief, PR…),
 * fills the lifecycle patch and picks the next state; TRANSITIONS lists, per stage, every
 * state it may go to and when. on-exit checks each move against it (checkTransition).
 *
 * Handlers get { identifier, lc, cfg, patch, fixRound, next (the default), deps } and return
 * { next, relaunch } (relaunch: the same stage once more) or { stop: true } (they already
 * handed the issue over and nothing else must happen). `deps` are the watch-level helpers
 * that still live in bin/issue-miner.js (needsHuman, startQa, redeployQa, readyAfterQa,
 * releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText).
 */

/** stage → [{ to, when }]: every state on-exit may move a stage to. */
/**
 * Commits on HEAD past `base` plus 1 for uncommitted changes; null when git cannot tell (then
 * the caller goes on as before).
 */
export function branchChanges(dir: string, base: string): number | null {
  const ahead = spawnSync('git', ['-C', dir, 'rev-list', '--count', `${base}..HEAD`], { encoding: 'utf8' });
  const dirty = spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' });
  if (ahead.status !== 0 || dirty.status !== 0) return null;
  return (Number(ahead.stdout.trim()) || 0) + (dirty.stdout.trim() ? 1 : 0);
}

export const TRANSITIONS: Partial<Record<State, Transition[]>> = {
  triaging: [
    { to: 'coding', when: 'triage says implement (plan gate off, or the plan is approved)' },
    { to: 'planning', when: 'triage says implement and the plan gate is on' },
    { to: 'reviewing', when: 'resume: the branch needs a review' },
    { to: 'opening-pr', when: 'resume: the branch is ready for its PR' },
    { to: 'pr-fixing', when: 'resume: the PR has review comments to address' },
    { to: 'qa-briefing', when: 'resume: the PR is open and E2E QA is on' },
    { to: 'pr-open', when: 'resume: the PR is open and E2E QA is off' },
    { to: 'done', when: 'already done on the default branch (triage.autoClose)' },
    { to: 'on-hold', when: 'no verdict, a hold verdict, already done without autoClose, or a resume that cannot work' },
  ],
  planning: [{ to: 'awaiting-approval', when: 'the plan is written' }],
  coding: [
    { to: 'reviewing', when: 'the checks pass (or none are configured)' },
    { to: 'fixing', when: 'the checks fail and a fix round is left' },
    { to: 'on-hold', when: 'the session changed nothing (no commit on the branch, nothing uncommitted): its last message says why' },
  ],
  reviewing: [
    { to: 'reviewing', when: 'a required review skill was not run: once more' },
    { to: 'opening-pr', when: 'nothing blocking, or the fix rounds are used up' },
    { to: 'fixing', when: 'findings to fix and a round left' },
  ],
  fixing: [
    { to: 'reviewing', when: 'the checks pass (or none are configured)' },
    { to: 'fixing', when: 'the checks fail and a fix round is left' },
  ],
  'opening-pr': [
    { to: 'qa-briefing', when: 'PR found and E2E QA is on' },
    { to: 'pr-open', when: 'PR found and E2E QA is off' },
    { to: 'merged', when: 'the PR found is already merged' },
    { to: 'opening-pr', when: 'no PR: the session could not push, issue-miner did, one more try' },
  ],
  'qa-briefing': [
    { to: 'qa-running', when: 'QA starts on an existing target' },
    { to: 'qa-provisioning', when: 'QA needs a new env first' },
    { to: 'final-reviewing', when: 'QA skipped or not worth it, final review on' },
    { to: 'pr-open', when: 'QA skipped, not worth it or not runnable' },
  ],
  'qa-fixing': [
    { to: 'qa-provisioning', when: 'our own env: redeploy it on the fix' },
    { to: 'qa-briefing', when: 'any other target: a fresh briefing' },
  ],
  'final-reviewing': [
    { to: 'final-reviewing', when: 'a required review skill was not run: once more' },
    { to: 'final-fixing', when: 'findings to fix in its one round' },
    { to: 'pr-open', when: 'clean (PR marked ready), findings left after the round, or no findings file' },
  ],
  'final-fixing': [{ to: 'final-reviewing', when: 'fixes pushed: a short follow-up check' }],
  'pr-open': [
    { to: 'pr-open', when: 'still open' },
    { to: 'merged', when: 'merged' },
    { to: 'closed', when: 'closed without merging' },
  ],
  'pr-fixing': [{ to: 'pr-open', when: 'review comments addressed and pushed' }],
  'pr-rebasing': [{ to: 'pr-open', when: 'rebased and pushed, or the rebase failed (flagged)' }],
  'release-monitoring': [
    { to: 'release-failed', when: 'the check found a regression' },
    { to: 'release-waiting', when: 'more checks or release stages to come' },
    { to: 'released', when: 'every stage deployed and checked' },
  ],
  'release-fixing': [{ to: 'release-failed', when: 'the revert / fix PR is drafted (or the session opened none)' }],
};

/** Is `from → to` one of the moves TRANSITIONS lists? Stages without handlers keep their state. */
export function allowedTransition(from: string, to: string): boolean {
  const list = TRANSITIONS[from as State];
  if (!list) return to === from;
  return list.some((t) => t.to === to);
}

/**
 * Check a move against TRANSITIONS: a move it does not list is a bug in a handler. Under
 * ISSUE_MINER_STRICT_MACHINE (the tests) it throws; otherwise it is logged and kept.
 */
export function checkTransition(identifier: string, from: string, to: State): State {
  if (allowedTransition(from, to)) return to;
  const msg = `unexpected transition ${from} → ${to} (not in lib/on-exit.js TRANSITIONS)`;
  if (process.env.ISSUE_MINER_STRICT_MACHINE) throw new Error(msg);
  logEvent(identifier, 'error', msg);
  return to;
}

export const ON_EXIT_HANDLERS: Partial<Record<State, ExitHandler>> = {
  'triaging': async function onTriaging(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    const triage = readTriage(identifier);
    clearTriage(identifier);
    patch.triage = triage ? { verdict: triage.verdict, summary: triage.summary, evidence: triage.evidence ?? [] } : null;
    if (!triage) {
      next = 'on-hold';
      patch.attention = 'triage wrote no verdict — check the issue and `issue-miner advance <ID> coding` to implement it anyway.';
    } else if (triage.verdict === 'implement') {
      next = stateAfterTriage(lc, cfg);
      logEvent(identifier, 'info', `triage: implement — ${triage.summary}`);
    } else if (triage.verdict === 'resume') {
      const problem = resumeProblem(triage);
      if (problem) {
        next = 'on-hold';
        patch.attention = `triage wants to resume it but ${problem}: ${triage.summary}`;
        return { next, relaunch };
      }
      try {
        Object.assign(patch, adoptBranchWorktree(identifier, lc, triage.branch, cfg.worktrees));
      } catch (err) {
        next = 'on-hold';
        patch.attention = `cannot resume on ${triage.branch}: ${(err as Error).message}`;
        return { next, relaunch };
      }
      patch.resumedFrom = { stage: triage.stage, branch: triage.branch, linearState: lc.linearState ?? null };
      if (triage.prUrl) patch.prUrl = triage.prUrl;
      next = (RESUME_STAGES as Record<string, State | null | undefined>)[triage.stage] ?? afterPrOpened(cfg);
      logEvent(identifier, 'info', `triage: resume ${triage.branch}${triage.prUrl ? ` (${triage.prUrl})` : ''} at "${triage.stage}" — ${triage.summary}`);
    } else if (triage.verdict === 'already-done') {
      logEvent(identifier, 'info', `triage: already done — ${describeTriage(triage)}`);
      if (cfg.triage.autoClose) next = 'done';
      else {
        next = 'on-hold';
        patch.attention = `verified as already done, close it on Linear: ${triage.summary}`;
      }
    } else {
      next = 'on-hold';
      patch.attention = `triage put it on hold: ${describeTriage(triage)}`;
    }
    return { next, relaunch };
    return { next, relaunch };
  },
  'planning': async function onPlanning(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    next = 'awaiting-approval';
    notify({ title: `issue-miner: ${identifier} plan ready`, message: `Add "${cfg.planGate.approvalLabel}" on Linear to start coding.` });
    return { next, relaunch };
    return { next, relaunch };
  },
  'coding': async function onCoding(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    // Nothing changed (the agent found it blocked or already done): no review, no PR, no Linear move.
    const dir = [lc.worktreePath, lc.workdirAbs, lc.projectAbs].find((d) => d && existsSync(d));
    if (dir && branchChanges(dir, stackContext(lc).diffBase ?? defaultBase(dir)) === 0) {
      const why = (sessionResultText(latestLog(identifier)) ?? '').replace(/\s+/g, ' ').trim();
      patch.attention = `coding changed nothing (no commit on the branch, nothing uncommitted)${why ? `. The agent said: ${truncateText(why, 280)}` : ''} — steer it and move it back to coding, or leave it on hold.`;
      logEvent(identifier, 'info', 'coding changed nothing: on hold, not reviewed');
      return { next: 'on-hold', relaunch };
    }
    next = gateChecks(identifier, lc, cfg, fixRound, patch) ?? 'reviewing';
    return { next, relaunch };
    return { next, relaunch };
  },
  'reviewing': async function onReviewing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    // The required review skills did not run: once more, with that said, before anything else.
    const skipped = skillsMissed(lc.reviewRequired, identifier);
    if (skipped.length && !lc.reviewRetry) {
      logEvent(identifier, 'info', `review: required skill(s) not run (${skipped.map((n) => `/${n}`).join(', ')}) — reviewing again`);
      patch.reviewRetry = skipped;
      clearReview(identifier);
      next = 'reviewing';
      relaunch = true;
      return { next, relaunch };
    }
    patch.reviewRetry = null;
    let review = reviewOf(identifier);
    const reviewedDir = [lc.workdirAbs, lc.worktreePath, lc.projectAbs].find((d) => d && existsSync(d));
    // Generated files edited by hand: blocking whatever the reviewer said (it may even have asked for it).
    if (review && reviewedDir) {
      const base = stackContext(lc).diffBase ?? defaultBase(reviewedDir);
      const touched = touchedGeneratedFiles(reviewedDir, { base, ...cfg.review });
      if (touched.length) {
        const files = new Set(touched.map((t) => t.file));
        review = {
          ...review,
          hasIssues: true,
          severity: 'blocking',
          issues: [...(review.issues ?? []).filter((i) => !files.has(i?.file ?? '')), ...generatedFindings(touched, base)],
        };
        writeReview(identifier, review);
        logEvent(identifier, 'info', `review: generated file(s) edited by hand → blocking: ${[...files].join(', ')}`);
      }
    }
    patch.reviewSummary = review?.summary ?? null;
    patch.reviewOpen = false;
    const human = humanOf(review);
    patch.reviewNeedsHuman = human.length
      ? human.map((i) => `${i.file ?? '?'}${i.line ? `:${i.line}` : ''} — ${i.problem}`)
      : null;
    if (human.length) logEvent(identifier, 'info', `review: ${human.length} finding(s) need a person (listed on the PR): ${truncateText(human[0]?.problem, 120)}`);
    const fixable = fixableOf(review);
    // What the next round (after fixing) verifies instead of re-reviewing everything
    // (the nits too when the fixer handles them).
    const toVerify: ReviewIssue[] = cfg.review?.fixNits ? [...fixable, ...(review?.issues ?? []).filter((i) => i?.severity === 'nit' && !i?.needsHuman)] : fixable;
    const head = reviewedDir ? spawnSync('git', ['-C', reviewedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() : null;
    patch.lastReview = fixable.length && head
      ? { round: fixRound, head, findings: toVerify.map(({ severity, file, line, problem, suggestion }) => ({ severity, file, line, problem, suggestion })) }
      : null;
    if (!reviewBlocks(review)) {
      console.log(chalk.green(`[on-exit] review ${identifier}: clean (${review?.summary ?? 'no summary'})`));
      logEvent(identifier, 'info', `review round ${fixRound}: nothing to fix${review?.issues?.length ? ` (${review.issues.length} nit/needs-a-person finding(s))` : ''}`);
      next = 'opening-pr';
    } else if (fixRound >= cfg.maxFixRounds) {
      console.log(chalk.yellow(`[on-exit] review ${identifier}: cap reached (${fixRound}/${cfg.maxFixRounds}) — opening PR with known issues.`));
      logEvent(identifier, 'info', `review round ${fixRound}: ${fixable.length} finding(s) left open, fix-round cap reached (${fixRound}/${cfg.maxFixRounds}) → opening the PR with them`);
      patch.reviewOpen = true;
      next = 'opening-pr';
    } else {
      console.log(chalk.magenta(`[on-exit] review ${identifier}: ${review ? fixable.length : '?'} issue(s) to fix, → fixing (round ${fixRound + 1})`));
      logEvent(identifier, 'info', `review round ${fixRound}: ${review ? `${fixable.length} to fix (${fixable.filter((i) => i.severity === 'blocking').length} blocking)` : 'no findings file'} → fix round ${fixRound + 1}`);
      next = 'fixing';
    }
    return { next, relaunch };
    return { next, relaunch };
  },
  'final-reviewing': async function onFinalReviewing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    const skipped = skillsMissed(lc.reviewRequired, identifier);
    if (skipped.length && !lc.reviewRetry) {
      logEvent(identifier, 'info', `final review: required skill(s) not run (${skipped.map((n) => `/${n}`).join(', ')}) — reviewing again`);
      patch.reviewRetry = skipped;
      clearReview(identifier);
      next = 'final-reviewing';
      relaunch = true;
      return { next, relaunch };
    }
    patch.reviewRetry = null;
    const review = reviewOf(identifier);
    const fixable = fixableOf(review);
    const nits = (review?.issues ?? []).filter((i) => i?.severity === 'nit');
    const human = humanOf(review);
    const round = lc.finalRound ?? 0;
    const dir = [lc.worktreePath, lc.workdirAbs, lc.projectAbs].find((d) => d && existsSync(d));
    const head = dir ? spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() : null;
    patch.finalReview = { at: new Date().toISOString(), round, head, summary: review?.summary ?? null, fixable: fixable.length, nits: nits.length, needsHuman: human.length, issues: review?.issues ?? [] };
    if (!review) {
      next = 'pr-open';
      patch.attention = `the final review wrote no findings file — \`issue-miner logs ${identifier}\`; the PR stays a draft`;
      return { next, relaunch };
    }
    if (fixable.length && round === 0) {
      logEvent(identifier, 'info', `final review: ${fixable.length} to fix (${fixable.filter((i) => i.severity === 'blocking').length} blocking) → fixing and pushing`);
      patch.lastReview = head ? { round: 'final', head, findings: [...fixable, ...(cfg.review?.fixNits ? nits : [])].map(({ severity, file, line, problem, suggestion }) => ({ severity, file, line, problem, suggestion })) } : null;
      next = 'final-fixing';
      return { next, relaunch };
    }
    next = 'pr-open';
    if (fixable.length) {
      patch.attention = `final review: ${fixable.length} finding(s) left after its fix round — ${truncateText(fixable[0]?.problem, 140)}${fixable.length > 1 ? ' …' : ''} (\`issue-miner lifecycle\`); the PR stays a draft`;
      logEvent(identifier, 'info', `final review: ${fixable.length} finding(s) left after the fix round — over to you`);
    } else {
      logEvent(identifier, 'info', `final review: clean${nits.length ? ` (${nits.length} nit(s))` : ''}${human.length ? ` · ${human.length} need a person` : ''} — handing the PR over`);
      readyAfterQa(identifier, lc.prUrl, cfg, lc.readyWhy ?? 'final review passed');
      if (human.length) patch.reviewNeedsHuman = human.map((i) => `${i.file ?? '?'}${i.line ? `:${i.line}` : ''} — ${i.problem}`);
    }
    return { next, relaunch };
    return { next, relaunch };
  },
  'final-fixing': async function onFinalFixing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    patch.finalRound = (lc.finalRound ?? 0) + 1;
    next = 'final-reviewing';
    clearReview(identifier);
    return { next, relaunch };
    return { next, relaunch };
  },
  'fixing': async function onFixing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    patch.fixRound = fixRound + 1;
    clearReview(identifier); // force the next review session to write a fresh file
    next = gateChecks(identifier, lc, cfg, fixRound + 1, patch) ?? 'reviewing';
    if (next === 'fixing') relaunch = true;
    return { next, relaunch };
    return { next, relaunch };
  },
  'opening-pr': async function onOpeningPr(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    // The session just opened it: GitHub search may not index it yet, so
    // prefer the URL it printed and the branch, then retry the search.
    const hintUrls = prUrlsIn(sessionResultText(latestLog(identifier)));
    const pr = findPrForIssue(identifier, { hintUrls, searchRetries: 2 });
    if (!pr) {
      // Often the push failed (a pre-push hook: typecheck, lint, generated types). Push it here:
      // either the hook's own error reaches you, or the session gets one more try with the
      // branch already on origin.
      const dir = lc.worktreePath && existsSync(lc.worktreePath) ? lc.worktreePath : null;
      const branch = lc.pushBranch ?? lc.branch;
      if (dir && branch && !branchPushed(dir, branch)) {
        const push = pushBranch(dir, branch);
        if (!push.ok) {
          const out = resolve(STATE_DIR, 'logs', `${identifier}-push-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
          writeFileSync(out, `${push.tail}\n`);
          logEvent(identifier, 'error', `opening-pr: git push of ${branch} failed — ${push.reason} (output: ${out})`);
          await needsHuman(identifier, `no PR: the branch could not be pushed (${push.reason}). Output in ${out}. Fix it in ${dir}, push, then \`issue-miner start ${identifier}\`.`, cfg);
          return { stop: true };
        }
        const tries = (lc.openPrTries ?? 0) + 1;
        if (tries < 2) {
          logEvent(identifier, 'info', `opening-pr: no PR, and ${branch} was not on origin — pushed it; opening the PR once more`);
          patch.openPrTries = tries;
          return { next: 'opening-pr', relaunch: true };
        }
      }
      await needsHuman(identifier, `no PR found after the opening-pr session. Open it by hand and run \`issue-miner set-pr ${identifier} <url>\`, or \`issue-miner start ${identifier}\` to retry.`, cfg);
      return { stop: true };
    }
    patch.openPrTries = null;
    patch.prUrl = pr.url;
    next = pr.isMerged ? 'merged' : afterPrOpened(cfg);
    return { next, relaunch };
    return { next, relaunch };
  },
  'qa-briefing': async function onQaBriefing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    const qa = startQa(identifier, lc, cfg);
    if (qa.abort !== undefined) {
      logEvent(identifier, 'info', `QA not started: ${qa.abort}`);
      return { stop: true };
    }
    Object.assign(patch, qa);
    next = qa.state;
    delete patch.state;
    clearQaBrief(identifier);
    return { next, relaunch };
    return { next, relaunch };
  },
  'qa-fixing': async function onQaFixing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    patch.qaRound = (lc.qaRound ?? 0) + 1;
    // Our own QA env: redeploy it on the pushed fix and re-run the same brief.
    // Anything else (an env someone else made, a shared one) gets a fresh briefing.
    const redeploy = qaAdapter.supportsEnvs && qaAdapter.canRedeploy(lc) ? redeployQa(identifier, lc, cfg) : null;
    if (redeploy) {
      Object.assign(patch, redeploy, { qaHead: prHeadOid(lc.prUrl) });
      next = 'qa-provisioning';
    } else {
      next = 'qa-briefing';
    }
    return { next, relaunch };
    return { next, relaunch };
  },
  'pr-open': async function onPrOpen(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    const pr = findPrForIssue(identifier);
    if (pr?.isMerged || pr?.isClosed) {
      patch.prUrl = pr.url;
      next = pr.isMerged ? 'merged' : 'closed';
    }
    return { next, relaunch };
    return { next, relaunch };
  },
  'pr-fixing': async function onPrFixing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    // Claude pushed fixes; mark the latest review as observed so watch
    // doesn't immediately re-trigger pr-fixing for the same review.
    const pr = findPrForIssue(identifier);
    patch.lastReviewSeenAt = pr?.latestReview?.submittedAt ?? new Date().toISOString();
    next = 'pr-open';
    return { next, relaunch };
    return { next, relaunch };
  },
  'pr-rebasing': async function onPrRebasing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    const rb: RebaseRecord = lc.rebase ?? {};
    const cannot = /^CANNOT REBASE:\s*(.*)/m.exec(sessionResultText(latestLog(identifier)) ?? '')?.[1];
    const dir = lc.worktreePath;
    const res = cannot ? { ok: false, reason: cannot } : finishRebase({ dir: dir!, base: rb.base!, remoteBranch: rb.branch!, expectHead: rb.fromHead!, noVerify: cfg.rebase.pushNoVerify });
    if (res.ok) {
      patch.rebase = { ...rb, toHead: res.head, how: 'session' };
      if (rb.stackOf) {
        patch.stackOn = (lc.stackOn ?? []).map((s) => (s.id !== rb.stackOf ? s : rb.retarget ? { ...s, merged: true } : { ...s, head: rb.stackHead ?? s.head }));
        if (rb.retarget && lc.prUrl) {
          const rt = retargetPr(lc.prUrl, rb.retarget);
          logEvent(identifier, rt.ok ? 'info' : 'error', rt.ok ? `${prRef(lc.prUrl)} now targets ${rb.retarget}` : `retargeting ${prRef(lc.prUrl)} to ${rb.retarget} failed: ${rt.out}`);
        }
      }
      logEvent(identifier, 'info', `rebased on origin/${rb.base} (conflicts resolved) and pushed (${rb.fromHead?.slice(0, 7)} → ${res.head?.slice(0, 7)})`);
    } else {
      patch.rebase = { ...rb, failed: res.reason };
      patch.attention = `${lc.prUrl ? prRef(lc.prUrl) : 'the PR'} conflicts with ${rb.base} and was not rebased: ${res.reason}`;
    }
    next = 'pr-open';
    return { next, relaunch };
    return { next, relaunch };
  },
  'release-monitoring': async function onReleaseMonitoring(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    const check = readReleaseCheck(identifier);
    clearReleaseCheck(identifier);
    // A release-monitoring stage always has its release record (release-flow starts it).
    const rel = { ...lc.release } as ReleaseRecord;
    const verdict = check?.verdict && CHECK_VERDICTS.has(check.verdict) ? check.verdict : 'inconclusive';
    const entry: ReleaseCheck = {
      at: new Date().toISOString(),
      verdict,
      summary: check?.summary ?? 'the check wrote no verdict',
      findings: Array.isArray(check?.findings) ? check.findings : [],
      suspectedCause: check?.suspectedCause ?? null,
    };
    rel.checks = [...(rel.checks ?? []), entry];
    const total = cfg.release.checksAt.length;
    logEvent(identifier, verdict === 'regression' ? 'error' : 'info', `${rel.stage} check ${rel.checks.length}/${total}: ${verdict} — ${entry.summary}`);
    if (verdict === 'regression') {
      patch.release = rel;
      patch.attention = `regression on ${rel.stage} after the deploy: ${entry.summary}. Press b in the TUI (or \`issue-miner release-fix ${identifier}\`) for a draft revert/fix PR.`;
      next = 'release-failed';
      return { next, relaunch };
    }
    // A check asked by hand past the checks window (or after the release) settles the stage alone.
    const settles = rel.manualCheck && (!rel.deploy?.finishedAt || pastChecksWindow(rel.deploy.finishedAt, cfg.release.checksAt));
    delete rel.manualCheck;
    if (rel.checks.length < total && !settles) {
      rel.nextCheckAt = checkTime(rel.deploy!.finishedAt!, cfg.release.checksAt[rel.checks.length]!);
      patch.release = rel;
      next = 'release-waiting';
    } else {
      const passed = releaseStagePassed(rel, cfg);
      patch.release = passed.release;
      next = passed.state;
      logEvent(identifier, 'info', next === 'released'
        ? `released: ${passed.release.history.map((h) => h.stage).join(', ')} deployed and checked`
        : `${rel.stage} done — waiting for the ${passed.release.stage} ${passed.release.phase === 'tag' ? 'release' : 'deploy'}`);
    }
    if (verdict === 'inconclusive') patch.attention = `${rel.stage} check ${rel.checks.length}/${total} was inconclusive: ${entry.summary} — still following the release`;
    return { next, relaunch };
    return { next, relaunch };
  },
  'release-fixing': async function onReleaseFixing(ctx: ExitContext): Promise<ExitResult> {
    const { identifier, lc, cfg, patch, fixRound, deps } = ctx;
    const { needsHuman, startQa, redeployQa, readyAfterQa, releaseStagePassed, stateAfterTriage, afterPrOpened, truncateText } = deps;
    let { next } = ctx;
    let relaunch = false;
    let fix: { prUrl?: string; kind?: string; summary?: string } | null = null;
    try { fix = JSON.parse(readFileSync(releaseFixPath(identifier), 'utf8')); } catch { /* fall back to the session's text */ }
    const prUrl = fix?.prUrl ?? prUrlsIn(sessionResultText(latestLog(identifier)))[0] ?? null;
    const rel = { ...(lc.release as ReleaseRecord), fixPr: prUrl ? { url: prUrl, kind: fix?.kind ?? null, summary: fix?.summary ?? null, at: new Date().toISOString() } : null };
    patch.release = rel;
    patch.attention = prUrl
      ? `draft ${fix?.kind ?? 'revert/fix'} PR for the ${rel.stage} regression: ${prUrl} — review it and merge it`
      : `the release-fixing session opened no PR — \`issue-miner logs ${identifier}\`, then F / \`issue-miner release-fix ${identifier}\` to retry`;
    if (prUrl) logEvent(identifier, 'info', `draft ${fix?.kind ?? 'revert/fix'} PR opened: ${prUrl}`, { prUrl });
    next = 'release-failed';
    return { next, relaunch };
    return { next, relaunch };
  },
};
