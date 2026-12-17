import { touchedGeneratedFiles, defaultBase } from './generated.js';
import { planReviewSkills } from './review-skills.js';
import { missedPromptLines } from './missed.js';
import { steerPromptLines } from './steer.js';
import { qaLabelOverride, QA_LABELS, diffSignals, qaTrackRecord, testsOrDocsOnly } from './qa-value.js';
import { markPrReady } from './gh.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { WORKSPACE_ROOT } from './config.js';
import { getLifecycle, upsertLifecycle, loadLifecycle } from './lifecycle.js';
import { markActive, updateActive, liveSession } from './active.js';
import { spawnAgentSession, spawnPassThrough } from './spawner.js';
import { reviewPath, writeReview } from './reviews.js';
import { paperclipAllowed, readIssueTask } from './paperclip.js';
import { checksPassedLines } from './checks.js';
import type { Config, LifecycleRecord, State } from './types.js';
import type { Profile, SpawnResult } from './spawner.js';
import type { PromptIssue, StageContext } from './prompt.js';

type PromptBuilder = (issue: PromptIssue, ctx: StageContext) => string;

/** The issue's record, read again after a step that wrote it. */
function reload(identifier: string): LifecycleRecord {
  const lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  return lc;
}

/** Whether the issue `id` is tracked and its PR merged. */
function isMerged(id: string): boolean {
  const st = getLifecycle(id)?.state;
  return st !== undefined && MERGED_STATES.has(st);
}

/** What launchStage did: a session started (its SpawnResult), or why none did. */
export type LaunchResult = SpawnResult | { skipped: string } | { deferred: string };

/** The worktree's HEAD sha, or null. */
function headOf(lc: LifecycleRecord): string | null {
  const dir = [lc.worktreePath, lc.workdirAbs, lc.projectAbs].find((d) => d && existsSync(d));
  return dir ? spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null : null;
}
import { planPath, readPlan } from './plans.js';
import { qaBriefPath, qaResultPath, readQaResult } from './qa.js';
import { qaAdapter } from './qa-adapter.js';
import { ensureIssueWorktree } from './worktree.js';
import { logEvent } from './events.js';
import { prHeadOid } from './gh.js';
import { ciGate, writeCiFinding } from './ci-gate.js';
import { stackParent, MERGED_STATES } from './stack.js';
import { triagePath } from './triage.js';
import {
  buildTriagePrompt,
  buildPlanningPrompt,
  buildCodingPrompt,
  buildReviewPrompt,
  buildReReviewPrompt,
  buildFixPrompt,
  buildOpeningPrPrompt,
  buildPrFixPrompt,
  buildQaFixPrompt,
  buildReleaseCheckPrompt,
  buildRebasePrompt,
  buildReleaseFixPrompt,
  buildFinalReviewPrompt,
} from './prompt.js';
import { releaseCheckPath, releaseFixPath, stageConfig, checkTime, ensureReleaseDir } from './release.js';

const PROMPT_BUILDERS: Record<string, PromptBuilder> = {
  triaging: buildTriagePrompt,
  planning: buildPlanningPrompt,
  coding: buildCodingPrompt,
  reviewing: buildReviewPrompt,
  fixing: buildFixPrompt,
  'opening-pr': buildOpeningPrPrompt,
  'qa-briefing': (issue, ctx) => qaAdapter.briefPrompt(issue, ctx),
  'qa-fixing': buildQaFixPrompt,
  'pr-fixing': buildPrFixPrompt,
  'pr-rebasing': buildRebasePrompt,
  'final-reviewing': buildFinalReviewPrompt,
  'final-fixing': (issue, ctx) => buildFixPrompt(issue, { ...ctx, pushFixes: true }),
  'release-monitoring': buildReleaseCheckPrompt,
  'release-fixing': buildReleaseFixPrompt,
};

/** Stages that never take a concurrency slot when cfg.release.usesSlot is off. */
export function offSlotStage(cfg: Pick<Config, 'release'>, state: State | string): boolean {
  return state === 'release-monitoring' && !cfg.release?.usesSlot;
}

/** Lifecycle states that run an agent session. */
export const AGENT_STAGES = new Set(Object.keys(PROMPT_BUILDERS));

/**
 * Agent profile for a stage: `stageAgents[state]` if set, else the default
 * agent; for claude profiles `stageModels[state]` then picks the model.
 */
/**
 * The prompt variant a stage runs as: "re-reviewing" for a review after a fix round
 * that has the previous round's findings (a narrow follow-up), else the state itself.
 */
export function stageVariant(lc: Pick<LifecycleRecord, 'state' | 'finalRound' | 'fixRound' | 'lastReview'>): State | 're-reviewing' {
  if (lc.state === 'final-reviewing') return (lc.finalRound ?? 0) > 0 && lc.lastReview?.head && lc.lastReview.findings?.length ? 're-reviewing' : lc.state;
  return lc.state === 'reviewing' && (lc.fixRound ?? 0) > 0 && lc.lastReview?.head && lc.lastReview.findings?.length ? 're-reviewing' : lc.state;
}

/** stageAgents / stageModels for a stage; "re-reviewing" falls back to "reviewing". */
export function agentForStage(cfg: Config, state: string, identifier: string | null = null): Profile {
  const pick = (map: Partial<Record<string, string>> | undefined) => map?.[state] ?? (state === 're-reviewing' ? map?.reviewing : undefined);
  const name = pick(cfg.stageAgents);
  let base: Profile = name ? { name, ...cfg.agents[name] } as Profile : cfg.agent;
  // A Paperclip profile only for the issues `paperclip.issues` lists (when set); others stay local.
  if (base.backend === 'paperclip' && !paperclipAllowed(cfg, identifier)) base = cfg.agent;
  if (base.backend === 'paperclip') return base;
  const model = pick(cfg.stageModels);
  if (!model || !/(^|\/)claude$/.test(base.bin ?? '')) return base;
  const args = (base.args ?? []).filter((a: string, i: number, all: string[]) => a !== '--model' && all[i - 1] !== '--model');
  return { ...base, name: `${base.name}:${model}`, args: [...args, '--model', model] };
}

/**
 * Spawn the agent session for the issue's *current* lifecycle stage.
 * The lifecycle entry is the source of truth for project/agent/PR context.
 */
/**
 * The repo's own "open a PR" skill (e.g. my's `wr-pr`, booking's
 * `create-booking-pr`): `.claude/skills/<name>/SKILL.md` with a name ending in
 * "pr", in the workdir or a parent up to the repo top. Review skills
 * (`api-pr-review`) do not match.
 */
export function findRepoPrSkill(dir: string | undefined): string | null {
  return findRepoSkills(dir, /(^|-)pr$/)[0] ?? null;
}

/**
 * The repo's own review skills (names ending in "review": my's `wr-review`,
 * `api-pr-review`, `graphql-schema-review`…), nearest first.
 */
export function findRepoReviewSkills(dir: string | undefined): string[] {
  return findRepoSkills(dir, /(^|-)review$/);
}

/** Skills in `.claude/skills/` whose name matches `re`, from `dir` up to the repo top. */
export function findRepoSkills(dir: string | undefined, re: RegExp): string[] {
  const out: string[] = [];
  let cur = dir;
  while (cur && cur !== WORKSPACE_ROOT && cur !== dirname(cur)) {
    const skillsDir = resolve(cur, '.claude', 'skills');
    if (existsSync(skillsDir)) {
      for (const n of readdirSync(skillsDir).sort()) {
        if (re.test(n) && existsSync(resolve(skillsDir, n, 'SKILL.md')) && !out.includes(n)) out.push(n);
      }
    }
    if (existsSync(resolve(cur, '.git'))) break; // repo top (a worktree has a .git file)
    cur = dirname(cur);
  }
  return out;
}

/**
 * Where an issue's session starts: the top of its repo checkout (the issue's
 * worktree, else the project's repo), so Claude Code loads that repo's
 * CLAUDE.md, .claude/settings.json (hooks), skills and agents. The workspace root
 * only when the project is not in a git repo.
 */
/**
 * Which review skills a review runs (reviewSkills, required: checked after the session) and
 * which checklists the coding agent reads to check its own work; the repo's known misses.
 */
function reviewSkillContext(lc: LifecycleRecord, cfg: Config): Pick<StageContext, 'reviewSkills' | 'checklistSkills' | 'missedLines' | 'missedReviewLines' | 'qaVerdict'> {
  const top = lc.worktreePath ?? lc.repoTop ?? null;
  const found = findRepoReviewSkills(lc.workdirAbs ?? lc.projectAbs);
  const plan = planReviewSkills(top, found, cfg.review);
  const repo = top ? basename(top) : null;
  const reviews = ['reviewing', 'final-reviewing'].includes(lc.state);
  return {
    reviewSkills: reviews ? plan.run : [],
    checklistSkills: ['coding', 'fixing', 'final-fixing', 'qa-fixing', 'pr-fixing'].includes(lc.state) ? plan.checklists : [],
    missedLines: missedPromptLines(repo),
    missedReviewLines: reviews ? missedPromptLines(repo, { role: 'review' }) : [],
    qaVerdict: lc.qa?.verdict ?? null,
  };
}

export function sessionCwd(lc: LifecycleRecord): string {
  if (lc.worktreePath && existsSync(lc.worktreePath)) return lc.worktreePath;
  const dir = [lc.workdirAbs, lc.projectAbs].find((d) => d && existsSync(d));
  if (!dir) return WORKSPACE_ROOT;
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return top.status === 0 && top.stdout.trim() ? top.stdout.trim() : WORKSPACE_ROOT;
}

export function launchStage(identifier: string, cfg: Config): LaunchResult {
  let lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  const build = PROMPT_BUILDERS[lc.state];
  if (!build) throw new Error(`Cannot launch stage for state="${lc.state}" (${identifier}).`);
  // One session per issue: a second one would race the first on the worktree, and both
  // exits would advance the issue (e.g. two QA env creations).
  const live = liveSession(identifier);
  if (live) throw new Error(`${identifier} already has a ${live.stage ?? ''} session running (pid ${live.pid}); wait for it or \`issue-miner abort ${identifier}\` first`);

  // A worktree recorded but gone (removed by cleanup, a moved checkout): make it again from its
  // branch instead of letting the session run in the project's own checkout.
  const worktreeGone = Boolean(lc.workdirRel && lc.worktreePath && !existsSync(lc.worktreePath));
  if (worktreeGone) logEvent(identifier, 'info', `worktree missing (${lc.workdirRel}) — making it again`);
  if (cfg.worktrees?.enabled && (!lc.workdirRel || worktreeGone) && lc.projectAbs) {
    try {
      const parent = stackParent(lc);
      const wt = ensureIssueWorktree({ identifier, projectAbs: lc.projectAbs }, cfg.worktrees, { base: parent ? `origin/${parent.branch}` : null });
      // Stacked: remember the blocker head this branch starts from (re-stacking rebases from it).
      const stackOn = parent ? (lc.stackOn ?? []).map((s) => (s === parent ? { ...s, head: spawnSync('git', ['-C', wt.repoTop, 'rev-parse', `origin/${parent.branch}`], { encoding: 'utf8' }).stdout.trim() || null } : s)) : lc.stackOn;
      lc = upsertLifecycle(identifier, { ...wt, worktreeError: null, ...(parent ? { stackOn } : {}) });
      logEvent(identifier, 'info', `worktree ready on ${lc.branch}: ${lc.workdirRel}${parent ? ` (stacked on ${parent.id}'s ${parent.branch})` : ''}`);
    } catch (err) {
      // Fall back to working in the project dir itself, like before worktrees existed.
      const msg = (err as Error).message;
      console.error(`[worktree] ${identifier}: ${msg} — falling back to ${lc.projectRel}`);
      lc = upsertLifecycle(identifier, { worktreeError: msg });
      logEvent(identifier, 'error', `worktree failed (${msg}) — working in ${lc.projectRel}`);
    }
  }

  const issue: PromptIssue = {
    identifier,
    title: lc.title,
    description: lc.description ?? '',
    url: lc.url,
    labels: lc.labels ?? [],
    state: lc.linearState ?? 'Todo',
    comments: lc.comments ?? [],
    attachments: lc.attachments ?? [],
  };
  const qaResult = readQaResult(identifier);
  const ctx: StageContext = {
    projectRel: lc.projectRel,
    workdir: lc.workdirRel ?? null,
    branch: lc.branch ?? null,
    pushBranch: lc.pushBranch ?? null,
    resumed: Boolean(lc.resumedFrom),
    linearState: lc.linearState ?? null,
    prUrl: lc.prUrl ?? null,
    fixRound: lc.fixRound ?? 0,
    qaRound: lc.qaRound ?? 0,
    reviewPath: reviewPath(identifier),
    reviewSummary: lc.reviewOpen ? lc.reviewSummary : null,
    reviewNeedsHuman: lc.reviewNeedsHuman ?? null,
    planPath: planPath(identifier),
    triagePath: triagePath(identifier),
    hasPlan: Boolean(readPlan(identifier)),
    qaBriefPath: qaBriefPath(identifier),
    prSkill: lc.state === 'opening-pr' ? findRepoPrSkill(lc.workdirAbs ?? lc.projectAbs) : null,
    // E2E QA follows: the PR stays a draft until it passes (issue-miner marks it ready).
    draftPr: lc.state === 'opening-pr' && Boolean(cfg.qa?.enabled && cfg.qa?.draftUntilPass),
    rebase: lc.state === 'pr-rebasing' ? (lc.rebase ?? null) : null,
    ...stackContext(lc),
    ...reviewSkillContext(lc, cfg),
    steerLines: steerPromptLines(identifier),
    qaResultPath: qaResultPath(identifier),
    qaReport: lc.qaRound && qaResult?.report ? qaResult.report.slice(0, 4000) : null,
    unattended: cfg.terminalApp === 'headless',
    lastReview: lc.lastReview ?? null,
    // Only for the review right after the checks (same commit); later stages run their own.
    checksPassedLines: lc.state === 'reviewing' && lc.lastChecks?.ok ? checksPassedLines(lc.lastChecks, headOf(lc)) : [],
    reviewRules: cfg.review ?? {},
    qaValue: { lowValueSkip: cfg.qa?.lowValueSkip !== false, override: qaLabelOverride(lc.labels), costHint: null },
    fixNits: cfg.review?.fixNits ?? true,
    generatedTouched: ['reviewing', 'fixing'].includes(lc.state)
      ? touchedGeneratedFiles(lc.workdirAbs ?? lc.projectAbs, { base: stackContext(lc).diffBase ?? null, ...cfg.review })
      : [],
    ...(cfg.qa?.enabled && ['qa-briefing', 'qa-fixing'].includes(lc.state) ? qaAdapter.promptContext({ identifier, lc, cfg }) : {}),
    ...(lc.state === 'release-monitoring' || lc.state === 'release-fixing' ? releaseContext(identifier, lc, cfg) : {}),
  };

  // The PR's CI first: QA waits while it runs, and a red CI goes back to a fix round.
  if (lc.state === 'qa-briefing' && cfg.qa?.enabled) {
    const held = ciBeforeQa(identifier, lc, cfg);
    if (held) return held;
    lc = reload(identifier);
  }

  // The issue's qa:skip label: no QA at all (a re-run after fixes still tests).
  if (lc.state === 'qa-briefing' && qaLabelOverride(lc.labels) === 'skip' && !lc.qaRound) {
    const reason = `the issue has the "${QA_LABELS.skip}" label`;
    upsertLifecycle(identifier, { state: 'pr-open', qa: { verdict: 'SKIPPED', reason }, awaitingSlot: false });
    logEvent(identifier, 'state', 'qa-briefing → pr-open', { from: 'qa-briefing', to: 'pr-open' });
    logEvent(identifier, 'info', `QA skipped: ${reason}`);
    if (lc.prUrl && cfg.qa?.draftUntilPass) markPrReady(lc.prUrl);
    return { skipped: `QA skipped: ${reason}` };
  }
  // Is E2E QA worth it: what the diff touches and what QA found on this repo before (lib/qa-value.js).
  if (lc.state === 'qa-briefing' && !lc.qaRound && ctx.qaValue?.lowValueSkip && ctx.qaValue.override !== 'required') {
    const dir = [lc.worktreePath, lc.workdirAbs, lc.projectAbs].find((d) => d && existsSync(d));
    const signals = dir ? diffSignals(dir, stackContext(lc).diffBase ?? defaultBase(dir), { uiPaths: cfg.qa?.uiPaths, repoTop: lc.repoTop }) : null;
    if (cfg.qa?.skipTestsOnly !== false && signals && testsOrDocsOnly(signals)) {
      const reason = `the PR changes only tests / docs (${signals.files.length} file(s)): nothing a running system would show`;
      upsertLifecycle(identifier, { state: 'pr-open', qa: { verdict: 'SKIPPED', reason }, awaitingSlot: false });
      logEvent(identifier, 'state', 'qa-briefing → pr-open', { from: 'qa-briefing', to: 'pr-open' });
      logEvent(identifier, 'info', `QA skipped: ${reason}`);
      if (lc.prUrl && cfg.qa?.draftUntilPass) markPrReady(lc.prUrl);
      return { skipped: `QA skipped: ${reason}` };
    }
    let record = null;
    try { record = qaTrackRecord(loadLifecycle(), lc.repoTop ? basename(lc.repoTop) : null); } catch { /* unreadable: no record */ }
    ctx.qaValue = { ...ctx.qaValue, signals, record };
  }
  if (ctx.qaCostHint) ctx.qaValue = { ...ctx.qaValue, costHint: ctx.qaCostHint };
  // E2E QA again on a PR head it already gave a verdict for: nothing changed, keep that verdict.
  if (lc.state === 'qa-briefing') {
    const skip = qaUnchanged(identifier, lc, cfg);
    if (skip) return skip;
    lc = reload(identifier);
  }

  const variant = stageVariant(lc);
  const agent = agentForStage(cfg, variant, identifier);
  // The review skills this session must run (checked on exit): a full review only.
  if (['reviewing', 'final-reviewing'].includes(lc.state)) {
    lc = upsertLifecycle(identifier, { reviewRequired: variant === 're-reviewing' ? [] : ctx.reviewSkills });
  }
  // Paperclip loop mode: a head its review loop approved is not reviewed again here; the
  // review stage passes straight to on-exit with the reviewer's findings (synced back).
  const loopMode = Boolean(cfg.paperclip?.loop) && paperclipAllowed(cfg, identifier);
  // Also the final review's re-review after a final fix round: the loop reviewed those fixes.
  const loopReviewable = lc.state === 'reviewing' || (lc.state === 'final-reviewing' && variant === 're-reviewing');
  const reviewedHead = loopMode && loopReviewable ? readIssueTask(identifier)?.reviewedHead : null;
  // Skip only when the approved head is the PR's head (else the branch's local head when there
  // is no PR yet); anything else gets a real review here.
  const currentHead = reviewedHead ? (lc.prUrl ? prHeadOid(lc.prUrl) : headOf(lc)) : null;
  const passThrough = Boolean(reviewedHead) && reviewedHead === currentHead;
  if (reviewedHead && !passThrough) logEvent(identifier, 'info', `Paperclip's review loop approved ${reviewedHead.slice(0, 7)}, but the ${lc.prUrl ? 'PR' : 'branch'} head is ${currentHead ? currentHead.slice(0, 7) : 'unknown'}: reviewing here`);
  if (passThrough) lc = upsertLifecycle(identifier, { reviewRequired: [] });
  // A coding-kind stage on Paperclip in loop mode carries the reviewer's instructions too.
  const reviewPrompt = loopMode && agent.backend === 'paperclip' && !['reviewing', 'final-reviewing'].includes(lc.state)
    ? buildReviewPrompt(issue, { ...ctx, ...reviewSkillContext({ ...lc, state: 'reviewing' }, cfg), checksPassedLines: [] })
    : null;

  // The launch's token: only the exit of this session may advance the issue (see on-exit).
  const run = randomUUID().slice(0, 8);
  const session = { run, stage: lc.state, startedAt: new Date().toISOString() };
  lc = upsertLifecycle(identifier, { session });
  markActive({ identifier, title: lc.title, projectRel: lc.projectRel, offSlot: offSlotStage(cfg, lc.state) });
  if (passThrough) {
    // The review file this stage would write: the Paperclip reviewer's verdict on that head.
    const approved = readIssueTask(identifier)?.review;
    writeReview(identifier, {
      identifier,
      round: lc.fixRound ?? 0,
      hasIssues: false,
      severity: approved?.issues?.length ? 'nit' : 'none',
      summary: approved?.summary ?? `Approved by the Paperclip review loop on ${reviewedHead.slice(0, 7)}.`,
      issues: approved?.issues ?? [],
    });
    const info = spawnPassThrough({ cwd: sessionCwd(lc), identifier, run, note: `review done on Paperclip: its review loop approved ${reviewedHead.slice(0, 7)}` });
    updateActive(identifier, { ...info, stage: lc.state });
    upsertLifecycle(identifier, { session: { ...session, ...lc.session, pid: info.pid, logPath: info.logPath } });
    logEvent(identifier, 'info', `review skipped: Paperclip's review loop already approved ${reviewedHead.slice(0, 7)}`, { stage: lc.state, logPath: info.logPath });
    return info;
  }
  const info = spawnAgentSession({
    cwd: sessionCwd(lc),
    prompt: (variant === 're-reviewing' ? buildReReviewPrompt : build)(issue, ctx),
    reviewPrompt,
    terminalApp: cfg.terminalApp,
    agent,
    identifier,
    run,
  });
  if (info) updateActive(identifier, { ...info, stage: lc.state });
  // The wrapper's pid (agent, then on-exit): the supervisor tells a stage whose process died
  // from one still running (lib/supervisor.js).
  if (info?.pid) upsertLifecycle(identifier, { session: { ...session, ...lc.session, pid: info.pid, logPath: info.logPath ?? null } });
  logEvent(identifier, 'launch', `${variant === lc.state ? lc.state : `${lc.state} (${variant})`} session started (${agent.name}${info?.pid ? `, pid ${info.pid}` : ''})`, { stage: lc.state, variant: variant === lc.state ? undefined : variant, logPath: info?.logPath ?? null });
  return info;
}

function releaseContext(identifier: string, lc: LifecycleRecord, cfg: Config): StageContext {
  ensureReleaseDir();
  const rel: Partial<NonNullable<LifecycleRecord['release']>> = lc.release ?? {};
  const checkIndex = rel.checks?.length ?? 0;
  const at = cfg.release.checksAt;
  const nextAt = at[checkIndex + 1];
  return {
    release: rel,
    stageCfg: rel.stage ? stageConfig(cfg, rel.stage) : null,
    checkIndex,
    checksTotal: at.length,
    windowEnd: rel.deploy?.finishedAt ? (nextAt !== undefined ? checkTime(rel.deploy.finishedAt, nextAt) : 'now') : 'now',
    monitorSkill: cfg.release.monitorSkill || null,
    prNumber: /\/pull\/(\d+)/.exec(lc.prUrl ?? '')?.[1] ?? null,
    releaseCheckPath: releaseCheckPath(identifier),
    releaseFixPath: releaseFixPath(identifier),
    releaseNotes: lc.releaseNotes ?? [],
  };
}

/**
 * The PR's CI before a QA briefing (lib/ci-gate.js). Returns null to go ahead, or what
 * happened instead: { deferred } (CI running: the issue waits, watch retries), the fixing
 * session it launched (CI red), or { skipped } (CI still red after the fix rounds).
 */
export function ciBeforeQa(identifier: string, lc: LifecycleRecord, cfg: Config, { gate = ciGate }: { gate?: typeof ciGate } = {}): LaunchResult | null {
  const g = gate(lc, cfg.qa ?? {});
  if (g.kind === 'go') {
    if (lc.ciWait || lc.ciFixRound) upsertLifecycle(identifier, { ciWait: null, ...(g.reason?.startsWith('CI green') ? { ciFixRound: null } : {}) });
    if (g.reason && lc.ciWait) logEvent(identifier, 'info', g.reason);
    return null;
  }
  if (g.kind === 'wait') {
    const first = lc.ciWait?.head !== g.head;
    upsertLifecycle(identifier, { ciWait: { head: g.head ?? '', since: new Date(g.since ?? Date.now()).toISOString() } });
    if (first) logEvent(identifier, 'info', `QA waits for the PR's CI: ${g.reason}`);
    return { deferred: `QA waits for the PR's CI: ${g.reason}` };
  }
  if (g.kind === 'human') {
    const attention = `${g.reason} — fix it, then \`issue-miner advance ${identifier} qa-briefing\``;
    upsertLifecycle(identifier, { state: 'pr-open', ciWait: null, awaitingSlot: false, attention });
    logEvent(identifier, 'state', 'qa-briefing → pr-open', { from: 'qa-briefing', to: 'pr-open' });
    logEvent(identifier, 'attention', attention);
    return { skipped: attention };
  }
  // Red CI: a fix round with the failed checks as the finding, then back through review to QA.
  const review = writeCiFinding(identifier, lc, g);
  // The follow-up review then checks the CI fix (lc.lastReview: what the fix round addressed).
  upsertLifecycle(identifier, {
    state: 'fixing', ciWait: null, ciFixRound: (lc.ciFixRound ?? 0) + 1, fixRound: (lc.fixRound ?? 0) + 1,
    lastReview: g.head ? { round: review.round, head: g.head, findings: review.issues } : (lc.lastReview ?? null),
  });
  logEvent(identifier, 'info', `${g.reason} → CI fix round ${(lc.ciFixRound ?? 0) + 1} before QA`);
  logEvent(identifier, 'state', 'qa-briefing → fixing', { from: 'qa-briefing', to: 'fixing' });
  return launchStage(identifier, cfg);
}

/** QA verdicts that tested the change: a re-run on the same head would say the same. */
export const TESTED_VERDICTS = new Set<string>(['PASS', 'FAIL', 'PARTIAL']);

/**
 * Before a QA briefing: when the last real QA verdict (lc.qaTested) was on the PR's current
 * head, skip QA and go back to pr-open with it — unless forced (lc.qaForce, `start --force`)
 * or qa.skipUnchanged is off. Otherwise remember the head this QA tests (lc.qaHead).
 * Returns { skipped: reason } when skipped, else null.
 */
export function qaUnchanged(identifier: string, lc: LifecycleRecord, cfg: Config): { skipped: string } | null {
  const head = prHeadOid(lc.prUrl);
  const last = lc.qaTested;
  if (head && last?.head === head && TESTED_VERDICTS.has(last.verdict) && !lc.qaForce && cfg.qa?.skipUnchanged !== false) {
    const reason = `QA not run again: ${head.slice(0, 7)} already got ${last.verdict} (${last.at?.slice(0, 16).replace('T', ' ')} UTC) and nothing was pushed since — \`issue-miner start ${identifier} --force\` re-runs it`;
    const attention = last.verdict === 'FAIL' ? `E2E QA failed on ${head.slice(0, 7)} and nothing was pushed since: fix it, or \`issue-miner start ${identifier} --force\` to test again` : undefined;
    upsertLifecycle(identifier, { state: 'pr-open', qa: { ...(lc.qa ?? {}), ...last, reason: 'unchanged since the last run' }, awaitingSlot: false, ...(attention ? { attention } : {}) });
    logEvent(identifier, 'state', `qa-briefing → pr-open`, { from: 'qa-briefing', to: 'pr-open' });
    logEvent(identifier, 'info', reason);
    return { skipped: reason };
  }
  upsertLifecycle(identifier, { qaHead: head, qaForce: null });
  return null;
}

/**
 * Prompt context of a stacked issue: the same-repo blocker branch it sits on (stackParent,
 * and whether that blocker merged meanwhile) and the other-repo PRs it is written against.
 */
export function stackContext(lc: LifecycleRecord): Pick<StageContext, 'stackParent' | 'stackOthers' | 'diffBase'> {
  const parent = stackParent(lc);
  const parentMerged = parent ? isMerged(parent.id) : false;
  const others = (lc.stackOn ?? []).filter((s) => !s.sameRepo && !isMerged(s.id));
  if (!parent && !others.length) return {};
  return {
    stackParent: parent ? { ...parent, merged: parentMerged } : null,
    stackOthers: others,
    diffBase: parent && !parentMerged ? `origin/${parent.branch}` : null,
  };
}
