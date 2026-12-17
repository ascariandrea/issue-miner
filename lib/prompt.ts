/**
 * Stage-specific Claude prompt builders for the issue lifecycle.
 *
 *   planning    — investigate + write an implementation plan; no code changes
 *   coding      — implement task locally + commit; no PR yet
 *   reviewing   — code-review local diff vs default branch; write findings file
 *   fixing      — read findings file; address issues; commit
 *   opening-pr  — push branch + open PR with "Fixes <ID>"
 *   qa-briefing — resolve the QA target for the PR + write the QA brief
 *   qa-fixing   — fix what E2E QA reported; push
 *   pr-fixing   — address human PR review comments; push
 *
 * Sessions are launched in fresh terminal tabs (or headless) with no prior
 * context, so each one starts from zero — important for "fresh eye" reviews.
 */

import { GITHUB_OWNER } from './config.js';
import { generatedPromptLines } from './generated.js';
import { qaValueLines } from './qa-value.js';
import type { RebaseRecord, ReleaseCheck, ReleaseDeploy, ReleaseRecord, StackParent } from './types.js';
import type { ReleaseStage } from './release.js';

/** The issue as a prompt shows it (stages.ts builds it from the lifecycle record). */
export interface PromptIssue {
  identifier: string;
  title?: string;
  description?: string;
  url?: string;
  labels?: string[];
  state?: string;
  comments?: { author: string; at: string; body: string }[];
  attachments?: { title?: string; url: string }[];
}

/**
 * What a stage's prompt knows beyond the issue (stages.ts launchStage). Every field is
 * optional: each builder reads its own. The QA adapter's promptContext adds its own fields.
 */
export interface StageContext {
  projectRel?: string;
  workdir?: string | null;
  branch?: string | null;
  pushBranch?: string | null;
  resumed?: boolean;
  linearState?: string | null;
  prUrl?: string | null;
  fixRound?: number;
  qaRound?: number;
  reviewPath?: string;
  reviewSummary?: string | null;
  reviewNeedsHuman?: string[] | null;
  planPath?: string;
  triagePath?: string;
  hasPlan?: boolean;
  qaBriefPath?: string;
  prSkill?: string | null;
  draftPr?: boolean;
  rebase?: RebaseRecord | null;
  stackParent?: StackParent | null;
  stackOthers?: StackParent[];
  diffBase?: string | null;
  reviewSkills?: string[];
  checklistSkills?: string[];
  missedLines?: string[];
  missedReviewLines?: string[];
  qaVerdict?: string | null;
  steerLines?: string[];
  qaResultPath?: string;
  qaReport?: string | null;
  qaBriefExtra?: string[];
  qaCostHint?: string | null;
  /** The adapter's last line for a QA fix (what happens after the push). */
  qaFixAfterPush?: string | null;
  unattended?: boolean;
  lastReview?: { round: number; head: string; findings: unknown[] } | null;
  checksPassedLines?: string[];
  reviewRules?: Record<string, unknown>;
  qaValue?: { lowValueSkip?: boolean; override?: string | null; costHint?: string | null; signals?: unknown; record?: unknown };
  fixNits?: boolean;
  generatedTouched?: string[];
  pushFixes?: boolean;
  // release-monitoring / release-fixing
  release?: Partial<ReleaseRecord> & { failure?: Partial<ReleaseCheck> };
  stageCfg?: Partial<ReleaseStage> | null;
  checkIndex?: number;
  checksTotal?: number;
  windowEnd?: string;
  monitorSkill?: string | null;
  prNumber?: string | null;
  releaseCheckPath?: string;
  releaseFixPath?: string;
  releaseNotes?: string[];
  // QA report (qa-done)
  verdict?: string;
  logPath?: string;
  runDir?: string | null;
  [adapterField: string]: unknown;
}

/** A GitHub PR as the one-off job prompts show it (jobs.ts JobPr, or a PR the watch found). */
export interface PromptPr {
  repo: string;
  number: number;
  url: string;
  title?: string;
  body?: string;
  state?: string;
  author?: string;
  headRefName?: string;
  baseRefName?: string;
  isDraft?: boolean;
  linearId?: string | null;
  labels?: string[];
}

/** What a job prompt knows beyond the PR. */
export interface JobPromptContext {
  workdir?: string | null;
  projectRel?: string;
  agent?: unknown;
  worktree?: { path: string; alias?: string } | null;
  reviewRules?: Record<string, unknown>;
  comment?: boolean;
  note?: string | null;
  reviewSkills?: string[];
  [adapterField: string]: unknown;
}

type Line = string | null;

/** A review finding as the review JSON holds it. */
interface Finding { severity?: string; file?: string; line?: number; problem?: string; suggestion?: string }

const COMMENT_MAX = 1500;
const COMMENTS_MAX = 8000;

function discussion(issue: PromptIssue): string[] {
  const lines: string[] = [];
  if (issue.attachments?.length) {
    lines.push('', 'Linked on the issue:', ...issue.attachments.map((a) => `- ${a.title ? `${a.title}: ` : ''}${a.url}`));
  }
  if (issue.comments?.length) {
    let budget = COMMENTS_MAX;
    const rendered: string[] = [];
    // Newest comments matter most ("done", "moved to …"): keep them when trimming.
    for (const c of [...issue.comments].reverse()) {
      const body = c.body.length > COMMENT_MAX ? `${c.body.slice(0, COMMENT_MAX)}…` : c.body;
      budget -= body.length;
      if (budget < 0) break;
      rendered.unshift(`- ${c.author} (${c.at.slice(0, 10)}): ${body.replace(/\n+/g, ' ')}`);
    }
    lines.push('', `Linear comments (${issue.comments.length}, oldest first${rendered.length < issue.comments.length ? `, ${issue.comments.length - rendered.length} older omitted` : ''}):`, ...rendered);
  }
  return lines;
}

export const NO_LINEAR_WRITES = 'Do NOT write to Linear (no comments, no status/label/assignee changes) — issue-miner manages the issue; you only read it.';

// The session starts at the repo top, but AGENTS.md files are not loaded automatically.
const CONVENTIONS = `Conventions: follow the repo's AGENTS.md / CLAUDE.md. Read the one at the repo root and the ones in the directories of the files you change (e.g. api/AGENTS.md) before writing or reviewing code; they win over general habits.`;

/** "Run the repo's review skills" for a review prompt, or null when it has none. */
function reviewSkillsLine(skills: string[] | undefined): Line {
  if (!skills?.length) return null;
  return `Required: run this repo's review skill${skills.length > 1 ? 's' : ''} ${skills.map((s) => `/${s}`).join(', ')} (Skill tool) on this branch's diff — for a skill that takes a scope, the branch (\`origin/main...HEAD\`), not a PR number. ${skills.length > 1 ? 'They encode' : 'It encodes'} the repo's rules and reviewer agents; issue-miner checks the session ran ${skills.length > 1 ? 'them' : 'it'}. Include every finding ${skills.length > 1 ? 'they report' : 'it reports'}, keeping ${skills.length > 1 ? 'their' : 'its'} severity (🔴 blocking, 🟡 should-fix, 🟢 nit): do not drop, merge away or downgrade one.`;
}

/**
 * Coding / fixing: check your own work the way the reviewer will, before the last commit:
 * the repo's review checklists, the AGENTS.md of each changed dir, lint / typecheck / tests,
 * words against code, and the repo's known misses.
 */
export function selfCheckLines(ctx: StageContext = {}): string[] {
  const lists = (ctx.checklistSkills ?? []).map((n) => `.claude/skills/${n}/SKILL.md`);
  return [
    `Before your last commit, check your own work the way the reviewer will — what you leave comes back as a fix round, or reaches the developer:`,
    lists.length
      ? `1. Read the checklists this repo reviews with: ${lists.join(', ')}. Apply every item that fits your diff (skip their git / workflow steps) and fix what fails.`
      : `1. Review your diff against the repo's rules (its AGENTS.md / CLAUDE.md and the docs they link) and fix what fails.`,
    `2. Re-read the AGENTS.md / CLAUDE.md of every directory you changed: naming, layering, tests and docs rules.`,
    `3. Run the lint, typecheck and unit tests of the packages you touched, and fix every failure.`,
    `4. Read \`git diff origin/HEAD...HEAD\` once more: every comment, docblock, description and doc says what the code does (order, units, null cases); no edited generated file; no debug leftovers; tests cover the changed behaviour.`,
    ...(ctx.missedLines ?? []),
    `In your final message, list the checklist items that applied and how the change meets them.`,
  ];
}

export function header(issue: PromptIssue, { projectRel, steerLines = [] }: { projectRel?: string; steerLines?: string[] } = {}): string {
  const labels = issue.labels?.length ? issue.labels.join(', ') : '(none)';
  return [
    `Linear issue ${issue.identifier}: ${issue.title}`,
    '',
    issue.description?.trim() || '(no description)',
    '',
    `URL: ${issue.url}`,
    `Labels: ${labels}`,
    `State: ${issue.state}`,
    projectRel ? `Project: ${projectRel}` : null,
    CONVENTIONS,
    ...discussion(issue),
    ...steerLines,
    '',
    NO_LINEAR_WRITES,
  ].filter((line) => line !== null).join('\n');
}

// Where the code lives: the issue's own worktree when enabled, else the project dir.
function workdirOf(ctx: StageContext): string | undefined {
  return ctx.workdir ?? ctx.projectRel;
}

export function worktreeLines(ctx: StageContext): Line[] {
  if (!ctx.workdir || ctx.workdir === ctx.projectRel) return [];
  return [
    `WORKDIR: ${ctx.workdir} — a dedicated git worktree, already on branch \`${ctx.branch}\`. Do all reads, edits, commits and pushes there; do NOT touch ${ctx.projectRel} and do NOT switch branches.`,
    ctx.pushBranch && ctx.pushBranch !== ctx.branch
      ? `This branch tracks origin/${ctx.pushBranch} (checked out elsewhere): push with \`git push origin HEAD:${ctx.pushBranch}\`, never to ${ctx.branch}.`
      : null,
    ctx.resumed
      ? `This branch already holds work started earlier (by a teammate or a previous session). Read \`git log origin/HEAD..HEAD\` and the diff first and continue it — do not restart, rewrite history or revert it unless it is clearly wrong.`
      : null,
    ...stackLines(ctx),
    `Dependencies may not be installed in the worktree yet. Install them inside it if you need to build/test (for pnpm projects nested in a parent pnpm workspace use \`pnpm install --ignore-workspace\` so the root lockfile is not touched).`,
  ];
}

/** What a stacked issue's sessions must know: the blocker branch it sits on, other PRs it builds on. */
export function stackLines(ctx: StageContext): string[] {
  const lines: string[] = [];
  const p = ctx.stackParent;
  if (p && !p.merged) {
    lines.push(`STACKED: this branch starts from \`${p.branch}\`, the open PR of ${p.id} (${p.prUrl}), which is not merged yet. Its changes are already in your branch: build on them, do not change or revert them (if they need a fix, say so in your final message). This issue's own work is \`git log origin/${p.branch}..HEAD\`.`);
  } else if (p?.merged) {
    lines.push(`STACKED: this branch was started on \`${p.branch}\` (${p.id}), which has been merged since. Its changes are on the default branch now.`);
  }
  for (const o of ctx.stackOthers ?? []) {
    lines.push(`DEPENDS ON: ${o.id}'s PR ${o.prUrl} in another repo, not merged yet. Write this change against it (read it with \`gh pr diff ${o.prUrl}\`), and do not reimplement it here.`);
  }
  return lines;
}

/** opening-pr: where a stacked PR points, and the merge order. */
function stackedPrLines(ctx: StageContext): string[] {
  const p = ctx.stackParent;
  const lines: string[] = [];
  if (p && !p.merged) {
    lines.push(`Required: this PR is STACKED on ${p.prUrl}. Open it against that branch (\`gh pr create --base ${p.branch} …\`, even if the repo's PR skill says otherwise), so its diff shows only this issue's commits, and start the body with "Stacked on ${p.prUrl} (${p.id}): merge that one first."`);
  } else if (p?.merged && p.head) {
    lines.push(`${p.id} (${p.prUrl}) was merged while this was being built: before pushing, run \`git fetch origin && git rebase --onto origin/${p.base ?? 'main'} ${p.head}\` so the branch holds only this issue's commits on top of the merged code (resolve conflicts if any), then open the PR against ${p.base ?? 'main'}.`);
  }
  for (const o of ctx.stackOthers ?? []) lines.push(`Mention in the body: "Depends on ${o.prUrl} (${o.id}): merge that one first."`);
  return lines;
}

export function unattendedLine(ctx: StageContext): Line {
  if (!ctx.unattended) return null;
  return [
    `You run unattended: nobody will answer questions. Make reasonable assumptions, note them in your final message, and finish the stage.`,
    `Nothing will rescue a command that hangs: give every test / build command a time limit (e.g. \`timeout 600 pnpm vitest run …\`), and never wait in a loop on \`pgrep -f <pattern>\` — the waiting shell's own command line contains the pattern, so it matches itself and never ends; wait for a background task with its own output or exit instead.`,
  ].join('\n');
}

export function join(lines: Line[]): string {
  return lines.filter((line) => line !== null).join('\n');
}

export function buildTriagePrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const dir = workdirOf(ctx);
  const id = issue.identifier;
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: TRIAGE`,
    unattendedLine(ctx),
    ctx.linearState && !['Todo', 'Backlog', 'Triage'].includes(ctx.linearState)
      ? `This issue is already "${ctx.linearState}" on Linear: work was probably started. Look for its branch and PR first.`
      : null,
    `Before anyone writes code, decide whether this issue still needs implementing. Do NOT change any code.`,
    `Check, in this order:`,
    `1. The Linear comments and linked items above: did someone say it is done, took it over, fixed it outside the code (DB query, admin tool, automation, config, another team), or call it obsolete?`,
    `2. GitHub: \`gh search prs ${id}${GITHUB_OWNER ? ` --owner ${GITHUB_OWNER}` : ''} --json repository,number,state,title,author,url\` (also search distinctive words from the title), \`git -C ${dir} log origin/HEAD -i --grep ${id} --oneline\`, and remote branches \`git -C ${dir} ls-remote --heads origin | grep -i ${id.toLowerCase()}\`.`,
    `3. The code on the default branch: does it already do what the issue asks? Check the specific requirement or bug and cite file:line. A merged PR that only mentions the issue is not proof; verify the actual fix.`,
    '',
    `Then WRITE ${ctx.triagePath} with this exact JSON shape:`,
    '```json',
    `{`,
    `  "verdict": "implement" | "already-done" | "on-hold",`,
    `  "summary": "1-3 plain sentences: what you found",`,
    `  "evidence": [ { "what": "e.g. merged PR / comment by a teammate / code", "link": "<url or file:line>" } ]`,
    `}`,
    '```',
    `- "implement": not done and nobody else is on it. Coding starts next.`,
    `- "already-done": the issue's outcome is in place (merged and verified in code, or confirmed done by the person who did it in the comments). Evidence is required. The issue is then closed as Done.`,
    `- "on-hold": someone else is actively on it (open PR, a recent "on it"), it is blocked or obsolete, or it needs a human decision. A human takes over.`,
    `- "resume": work was started for this issue (a branch with commits, maybe a PR) and it is not finished — continue it instead of starting over. Add to the JSON: "branch" (the existing remote branch), "prUrl" (if a PR exists) and "stage": "implement-more" (implementation incomplete), "review" (looks complete, not yet reviewed), "open-pr" (complete and reviewed, no PR yet), "pr-ready" (PR open, nothing to do but QA / human review) or "address-review" (PR has unaddressed review comments or failing CI). Use it only for this issue's own work; if the latest commits are from the last few hours by someone else, prefer "on-hold".`,
    `When unsure between "already-done" and "implement", prefer "on-hold". Then exit.`,
  ]);
}

export function buildPlanningPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: PLANNING`,
    unattendedLine(ctx),
    `Investigate ${workdirOf(ctx)} and write an implementation plan for this issue. Do NOT change any code.`,
    `Write the plan as Markdown to: ${ctx.planPath}`,
    `Cover: understanding of the problem, files/modules to change, approach, data/migration impact, tests to add, how QA can verify it, risks and open questions.`,
    `Keep it short enough for a human to approve in two minutes. Then exit.`,
  ]);
}

export function buildCodingPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: CODING`,
    unattendedLine(ctx),
    ctx.hasPlan ? `An approved implementation plan exists at ${ctx.planPath} — follow it.` : null,
    `Use the /implement-linear-task skill to plan and implement the task in ${workdirOf(ctx)}.`,
    ...generatedPromptLines(ctx.reviewRules),
    ...selfCheckLines(ctx),
    ctx.branch
      ? `Commit your work to the current branch (${ctx.branch}).`
      : `Commit your work to a feature branch named feature/${issue.identifier.toLowerCase()}-<short-slug>.`,
    `Do NOT push and do NOT open a PR yet — a separate local review pass will run next. Stop after the final commit.`,
  ]);
}

/**
 * Shared by the lifecycle review and `review` jobs: how to review and how to
 * grade. Severity is per issue, so a real bug cannot hide behind a "minor"
 * overall verdict.
 */
function reviewMethodLines(target: string, { repoSkills = [] }: { repoSkills?: string[] } = {}): string[] {
  // The repo's own review skill already runs its reviewer agents on the diff: running
  // /code-review (its own reviewer agents) on top doubled the cost of every first review.
  const method = repoSkills.length
    ? [
      `The repo's review skill above is the review: do NOT also run the /code-review skill. After it returns, check its findings against the code (drop the ones the code disproves, keep the grade of the rest), then add only what it cannot see: the points below.`,
    ]
    : [
      `Run the /code-review skill at high effort (Skill tool, skill "code-review", args "high") on ${target}. If it cannot target that diff, apply its method by hand: list candidate problems, then verify each one against the code before you report it.`,
      `Review it yourself — do not delegate the review to another agent.`,
    ];
  return [
    ...method,
    `Check, in order: the issue/PR's acceptance criteria are actually met; correctness (edge cases, null/empty inputs, error paths, ordering of side effects such as checks after writes); data integrity (migrations, transactions, idempotency); security; silent failures (swallowed errors, queries or configs that match nothing); tests covering the changed behaviour; project conventions (CLAUDE.md / AGENTS.md of the repo).`,
    ...gradingLines(),
  ];
}

function gradingLines(): string[] {
  return [
    `Grade every issue — the grade decides what gets fixed before the PR opens:`,
    `- "blocking": a correctness bug, wrong or partial side effect, data-integrity risk, security issue, unmet acceptance criterion.`,
    `- "should-fix": anything a user, an operator or the data could notice, even if unlikely. Always at least should-fix: swallowed errors (empty catch, \`.on('error', () => undefined)\`, errors logged and dropped where the caller needs them); reads and writes of the same data split across a transaction boundary; a new or changed timeout, limit, retry or concurrency; changed behaviour without a test; docs that now describe the old behaviour.`,
    `- "nit": wording, naming, line length, comment style, optional refactors. Only these are left unfixed.`,
    `When unsure, pick the higher grade.`,
    `Set "needsHuman": true on an issue the coding agent cannot fix by itself (secrets to seal, access or permissions it lacks, a product decision, another team's repo). It goes to the PR's "needs a person" list instead of a fix round.`,
    `Report pre-existing problems only when this change makes them worse or newly reachable.`,
  ];
}

/**
 * Follow-up review after a fix round (ctx.lastReview = { round, head, findings }): verify
 * the previous findings and the fix commits only. The whole branch was reviewed in
 * round 0, so this is a short check, cheap enough for a smaller model
 * (stageModels["re-reviewing"]).
 */
export function buildReReviewPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const dir = workdirOf(ctx);
  const prev = ctx.lastReview;
  if (!prev) throw new Error(`${issue.identifier}: a follow-up review needs the previous round's findings`);
  const finding = (i: Finding) => `- [${i.severity}] ${i.file ?? '?'}${i.line ? `:${i.line}` : ''} — ${i.problem}${i.suggestion ? ` → ${i.suggestion}` : ''}`;
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: REVIEW  (round ${ctx.fixRound ?? 0}, follow-up)`,
    unattendedLine(ctx),
    `The review of round ${prev.round} found the issues below; a fixing session then addressed them in the commits after ${prev.head.slice(0, 12)}. Verify the fixes — do NOT review the whole branch again, round 0 did that.`,
    `Previous findings:`,
    ...(prev.findings as Finding[]).map(finding),
    '',
    `1. The fix commits: \`git -C ${dir} log --oneline ${prev.head}..HEAD\` and \`git -C ${dir} diff ${prev.head}..HEAD\`.`,
    `2. For each previous finding: is it fixed, correctly and completely (read the code around it, and the test that covers it)? One that is not stays in your findings with its grade; one that is fixed is left out.`,
    `3. Review the fix commits themselves, every hunk of that diff, for new problems: a fix that breaks something else, a test that does not test the fix, a change beyond what the findings asked for.`,
    `4. Words against code: every comment, docblock, doc page, GraphQL/OpenAPI description and test name the fix commits wrote or touched must describe what the code now does (an ordering, a unit, a null case, which inputs are filtered). Open the code it describes and compare; a claim the code does not back is should-fix.`,
    `5. Behaviour the fixes locked in: a new test or doc that pins a contract (e.g. "null bounds when …", "sorted by …") is only right if that contract is good for the caller. Ask whether a client could misread it (null meaning two things, an order that looks meaningful but is not); if so, grade it like any finding.`,
    ...(ctx.checksPassedLines?.length
      ? [`6. ${ctx.checksPassedLines[0]}`]
      : [`6. If the repo's dependencies are installed in the worktree, run the unit tests of the files the fixes touched; a failure is blocking. Say in your summary what you ran.`]),
    ...generatedPromptLines(ctx.reviewRules, ctx.generatedTouched),
    `Review it yourself — do not delegate to another agent, and do not run the /code-review skill: this check covers the fix commits, not the whole branch.`,
    ...gradingLines(),
    '',
    `When done, WRITE your findings to: ${ctx.reviewPath}`,
    ...reviewJsonLines([`  "identifier": "${issue.identifier}",`, `  "round": ${ctx.fixRound ?? 0},`]),
    `Then exit.`,
  ]);
}

function reviewJsonLines(extra: string[] = []): string[] {
  return [
    `Use this exact JSON shape:`,
    '```json',
    `{`,
    ...extra,
    `  "hasIssues": true | false,`,
    `  "severity": "blocking" | "should-fix" | "nit" | "none",`,
    `  "summary": "one-line overall verdict",`,
    `  "issues": [ { "severity": "blocking" | "should-fix" | "nit", "needsHuman": false, "file": "<path>", "line": <num|null>, "problem": "...", "suggestion": "..." } ]`,
    `}`,
    '```',
    `hasIssues=true when ANY issue is blocking or should-fix and not needsHuman; "severity" is the worst grade ("none" when there are no issues).`,
  ];
}

export function buildReviewPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const dir = workdirOf(ctx);
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: REVIEW  (round ${ctx.fixRound ?? 0})`,
    unattendedLine(ctx),
    `You are reviewing this branch with fresh eyes: read the code as it stands, and judge it against the Linear issue above.`,
    ctx.diffBase
      ? `Diff to review: \`git -C ${dir} diff ${ctx.diffBase}...HEAD\` — only this issue's commits: the branch is stacked on ${ctx.stackParent?.id}'s PR, whose changes are not under review here.`
      : `Diff to review: \`git -C ${dir} diff $(git -C ${dir} rev-parse --abbrev-ref origin/HEAD)...HEAD\`. Fall back to \`git -C ${dir} diff origin/main...HEAD\` if needed.`,
    reviewSkillsLine(ctx.reviewSkills),
    ...(ctx.checksPassedLines ?? []),
    ...reviewMethodLines('the diff above', { repoSkills: ctx.reviewSkills ?? [] }),
    ...(ctx.missedReviewLines ?? []),
    ...generatedPromptLines(ctx.reviewRules, ctx.generatedTouched),
    '',
    `When done, WRITE your findings to: ${ctx.reviewPath}`,
    ...reviewJsonLines([`  "identifier": "${issue.identifier}",`, `  "round": ${ctx.fixRound ?? 0},`]),
    `Then exit.`,
  ]);
}

/**
 * Final review at handoff: the review a developer would run on the PR before reading it, on
 * the PR as it is now (QA fixes included), in a fresh session at the repo root. Its findings
 * get one fix round (pushed) and a short follow-up check before the PR is marked ready.
 */
export function buildFinalReviewPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const dir = workdirOf(ctx);
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: FINAL REVIEW  (before the PR goes to the developer)`,
    unattendedLine(ctx),
    `PR: ${ctx.prUrl}. Its work is done: reviewed locally, ${ctx.qaVerdict ? `E2E QA ${ctx.qaVerdict}` : 'QA done'}. Review it as the developer would before reading it, on the PR as it is now.`,
    `First make the worktree match the PR: \`git -C ${dir} fetch origin\` and, if the branch is behind its remote, \`git -C ${dir} pull --ff-only\`. The diff is \`git -C ${dir} diff origin/HEAD...HEAD\` (${ctx.diffBase ? `stacked: \`${ctx.diffBase}...HEAD\`` : 'the whole PR'}).`,
    ctx.reviewSkills?.length
      ? reviewSkillsLine(ctx.reviewSkills)
      : `Run the /code-review skill at high effort (Skill tool, skill "code-review", args "high") on that diff.`,
    `Then check the diff yourself for what a skill run can miss: the Linear issue's acceptance criteria are met, comments and docs match the code, tests cover the changed behaviour, nothing edits a generated file.`,
    ...(ctx.missedReviewLines ?? []),
    ...generatedPromptLines(ctx.reviewRules),
    ...gradingLines(),
    '',
    `When done, WRITE your findings to: ${ctx.reviewPath}`,
    ...reviewJsonLines([`  "identifier": "${issue.identifier}",`, `  "round": "final",`]),
    `Do not change code, comment on the PR or push. Then exit.`,
  ]);
}

export function buildFixPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: FIX  (round ${ctx.fixRound ?? 1})`,
    unattendedLine(ctx),
    `Read the latest local review findings from: ${ctx.reviewPath}`,
    ctx.fixNits === false
      ? `Fix every issue graded "blocking" or "should-fix" that is not marked "needsHuman". Leave "nit" issues and "needsHuman" ones alone (they are listed on the PR). Stay focused — do not add unrelated changes.`
      : `Fix every issue graded "blocking" or "should-fix" that is not marked "needsHuman". Fix the "nit" issues too when they are cheap and change no behaviour (wording, comments, docblocks, descriptions, naming, a missing note); leave a nit that needs a design change or a refactor, and say why in your final message. Leave "needsHuman" ones alone (they are listed on the PR). Stay focused — do not add unrelated changes.`,
    `When you change code, update every comment, docblock, doc and description that talks about it so it still says what the code does — do not write a comment that claims more than the code (an order, a unit, a guarantee).`,
    ...generatedPromptLines(ctx.reviewRules, ctx.generatedTouched),
    `If a finding asks you to edit a generated file, do not: make the change in its source, or leave it and say so in your final message.`,
    ...selfCheckLines(ctx),
    `Commit the fixes to the same feature branch with one commit per logical group.`,
    ctx.pushFixes
      ? `The PR is open: push the fixes (\`git push\`${ctx.pushBranch && ctx.pushBranch !== ctx.branch ? ` → \`git push origin HEAD:${ctx.pushBranch}\`` : ''}). A short follow-up check runs after you exit.`
      : `Do NOT push. A fresh review pass will run after you exit.`,
  ]);
}

export function buildPrFixPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: PR FIX  (human review requested changes)`,
    unattendedLine(ctx),
    ctx.prUrl ? `PR: ${ctx.prUrl}` : null,
    `Read the latest review comments via: \`gh pr view ${ctx.prUrl ?? '<PR>'} --comments\` and \`gh api repos/{owner}/{repo}/pulls/{number}/comments\` for inline review comments.`,
    `Use the /address-review-comments skill. Address every actionable comment in this round.`,
    ctx.steerLines?.length ? `The developer's newest note (above) is part of this round too: apply it even when the PR has no new comments.` : null,
    `Commit fixes to the same branch and push so the PR updates and the reviewer can re-review.`,
    `Reply to each addressed comment on the PR briefly explaining the fix.`,
  ]);
}

export function buildOpeningPrPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: OPEN PR`,
    unattendedLine(ctx),
    `The local review-fix loop is complete. Push the current feature branch to origin and open a GitHub PR.`,
    ctx.prSkill
      ? `This repo has its own PR skill: run /${ctx.prSkill} (Skill tool) for the title, body sections and \`gh\` calls, following its conventions exactly. You are pre-approved: skip every step where it shows the title/body for approval or asks a question, and go straight on to push and create the PR.`
      : `Follow the repo's PR conventions from its AGENTS.md / CLAUDE.md (title format, ticket suffix, required body sections). With none, use a Conventional Commits title without the Linear id.`,
    `Required: the PR body contains "Fixes ${issue.identifier}" so Linear auto-closes the issue on merge.`,
    ...stackedPrLines(ctx),
    ctx.draftPr ? `Required: open it as a DRAFT (\`gh pr create --draft …\`), even if the repo's PR skill or conventions say otherwise: E2E QA runs next, and issue-miner marks the PR ready for review once QA passes.` : null,
    ctx.reviewSummary ? `The local review loop ended with open findings — list them in the PR body: ${ctx.reviewSummary}` : null,
    ctx.reviewNeedsHuman?.length ? `The review found things only a person can do — list them in the PR body under a "Needs a person" heading:\n${ctx.reviewNeedsHuman.map((x) => `- ${x}`).join('\n')}` : null,
    `Write the body to a temp file and pass it with \`gh pr create --body-file <file>\` (never --body or a heredoc inside the command: shell quoting escapes the backticks and breaks the markdown). Check the result with \`gh pr view --json title,body\` and fix it with \`gh pr edit\` if it rendered wrong.`,
    `Print the PR URL as the last line of your final message. Exit when done.`,
  ]);
}

/** Generic briefing for a one-off `qa <pr>` job: write the brief only. */
export function buildJobQaBriefPrompt(pr: PromptPr, ctx: JobPromptContext = {}): string {
  return join([
    ...jobHeader(pr),
    '',
    `STAGE: JOB QA BRIEFING`,
    `Write the brief for an end-to-end QA run of this PR: the user-visible scenarios to verify, with the data and steps each one needs and what counts as a pass. Read it with \`gh pr view ${pr.number} --repo ${pr.repo} --json title,body,files\` and \`gh pr diff ${pr.number} --repo ${pr.repo}\`. Only write the brief: issue-miner launches the QA run after you exit.`,
    ctx.note ? `Requester's note on what to test: ${ctx.note}` : null,
    '',
    `When done, WRITE ${ctx.qaBriefPath} with this exact JSON shape:`,
    '```json',
    `{ "mode": "brief" | "skip" | "blocked", "brief": "<the full QA brief>", "reason": "<for skip / blocked: why>", "needs": ["<blocked: what must be provided first>"] }`,
    '```',
    `Use mode "skip" when the change has nothing E2E QA can exercise (CI/tooling, type-only, docs), or the PR is closed. Then exit.`,
  ]);
}

/**
 * Generic QA briefing (adapters that need no more than a brief text). The adapter
 * may add target-specific lines via ctx.qaBriefExtra.
 */
// Settled before any test env is created: a run that can only end BLOCKED costs an env and a run.
const BLOCKED_BRIEF_LINE = 'Before writing the brief, check each precondition the scenarios that matter need (an env var, feature flag, secret, template, queue binding, external account): is it set for the test env on the PR branch (e.g. `git grep <NAME>` in the repo\'s deploy config) or can the QA run set it itself? Use mode "blocked" when one is missing and nothing the QA run may do provides it, so no scenario that matters could pass: "reason" says which and why, "needs" lists what must be provided. No env is created then. Missing setup for a side scenario only is not "blocked": write the brief and say which scenarios are NOT TESTABLE.';

export function buildQaBriefPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    `STAGE: QA BRIEFING  (QA round ${ctx.qaRound ?? 0})`,
    unattendedLine(ctx),
    `PR: ${ctx.prUrl}`,
    `Write the brief for an end-to-end QA run of this PR: the user-visible scenarios to verify, with the data and steps each one needs and what counts as a pass. Only write the brief: issue-miner launches the QA run after you exit.`,
    `Read the PR with \`gh pr view ${ctx.prUrl} --json title,body,files\` and \`gh pr diff ${ctx.prUrl}\`, and use the Linear issue above. Where a scenario needs setup that may not exist in the test environment, say so, so the QA agent marks it NOT TESTABLE instead of forcing it.`,
    ctx.qaReport ? `This is a re-run after fixes. Previous QA report — verify those failures are gone, plus the original scenarios:\n${ctx.qaReport}` : null,
    ...(ctx.qaBriefExtra ?? []),
    ...(ctx.qaReport ? [] : qaValueLines(ctx.qaValue as Parameters<typeof qaValueLines>[0])),
    '',
    `When done, WRITE ${ctx.qaBriefPath} with this exact JSON shape:`,
    '```json',
    ctx.qaReport || ctx.qaValue?.lowValueSkip === false || ctx.qaValue?.override === 'required'
      ? `{ "mode": "brief" | "skip" | "blocked", "brief": "<the full QA brief>", "reason": "<for skip / blocked: why>", "needs": ["<blocked: what must be provided first>"] }`
      : `{ "mode": "brief" | "skip" | "low-value" | "blocked", "brief": "<the full QA brief>", "reason": "<for skip / low-value / blocked: why>", "needs": ["<blocked: what must be provided first>"], "checks": ["<low-value: what an E2E run would verify>"], "releaseNote": "<low-value, optional>" }`,
    '```',
    `Use mode "skip" when the change has nothing E2E QA can exercise (CI/tooling, type-only, docs, test-only), or the PR is closed. Then exit.`,
    BLOCKED_BRIEF_LINE,
  ]);
}

/**
 * After a QA run with a real verdict and qa.report on: post the result on the PR.
 * issue = { identifier, title }; jobs may have no identifier.
 */
export function buildQaReportPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    issue.identifier ? `Linear issue ${issue.identifier}: ${issue.title}` : null,
    `PR under test: ${ctx.prUrl}`,
    '',
    `STAGE: QA REPORT`,
    `You run unattended: nobody will answer questions.`,
    NO_LINEAR_WRITES,
    `An E2E QA run of this PR just finished with verdict ${ctx.verdict}. Its full output (summary line and ----- REPORT -----): ${ctx.logPath}${ctx.runDir ? `; artifacts: ${ctx.runDir}` : ''}.`,
    `Post one new comment on ${ctx.prUrl} (\`gh pr comment --body-file <tmp>\`) with the verdict, a table of the scenarios and their results, what was not tested and why, and the bugs found.`,
    `Never include tokens, cookies, passwords, OTPs or customer PII. Print the comment URL as the last line, then exit.`,
  ]);
}

export function buildQaFixPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: QA FIX  (round ${(ctx.qaRound ?? 0) + 1})`,
    unattendedLine(ctx),
    ctx.prUrl ? `PR: ${ctx.prUrl}` : null,
    `An E2E QA run of the PR failed. Its result (verdict, report, artifacts dir) is in: ${ctx.qaResultPath}`,
    `Reproduce from the report, fix the root cause in code (not the test), add/adjust automated tests, commit to the PR branch and push.`,
    `If a reported failure is not caused by this PR (pre-existing bug, flaky env, bad test data), do not change code for it: say so in your final message.`,
    ctx.qaFixAfterPush ?? `After pushing, exit: issue-miner re-runs QA on the new commit.`,
  ]);
}

/**
 * Standalone PR review — used by the watch loop when a new/changed PR is
 * detected in a tracked repo. Not part of the per-issue lifecycle.
 */
export function buildPrReviewPrompt(pr: PromptPr, ctx: JobPromptContext = {}): string {
  const { projectRel, agent, worktree } = ctx;
  return join([
    `GitHub PR #${pr.number} in ${pr.repo}: ${pr.title}`,
    `URL: ${pr.url}`,
    `Author: ${pr.author}`,
    `Branch: ${pr.headRefName}`,
    `Labels: ${pr.labels?.length ? pr.labels.join(', ') : '(none)'}`,
    projectRel ? `Project: ${projectRel}` : null,
    worktree ? `Existing worktree (CWD): ${worktree.path}${worktree.alias ? `  [alias: ${worktree.alias}]` : ''}` : null,
    '',
    `STAGE: PR REVIEW`,
    `Review this PR with fresh eyes. Focus on correctness, security, and project conventions (CLAUDE.md, AGENTS.md).`,
    worktree
      ? `You are running inside an existing worktree at ${worktree.path}. The PR branch is already checked out there — read the files directly (e.g. \`cat ./<path>\`, \`git diff origin/HEAD...HEAD\`). Cross-check with \`gh pr diff ${pr.number} --repo ${pr.repo}\` if you need GitHub's exact patch view.`
      : `Fetch the diff via: \`gh pr diff ${pr.number} --repo ${pr.repo}\`. The branch is NOT checked out locally — do not try to read files via the filesystem.`,
    `Use the /caveman:caveman-review skill (ultra-compressed format) — one inline comment per finding: location + problem + fix.`,
    `Post review via: \`gh pr review ${pr.number} --repo ${pr.repo} --comment --body-file <tmp>\` for the summary, and \`gh api repos/${pr.repo}/pulls/${pr.number}/comments\` for inline file/line comments.`,
    `If the PR looks clean, post a single approving comment (do not auto-approve). Then exit.`,
  ]);
}

export function jobHeader(pr: PromptPr): Line[] {
  return [
    `GitHub PR ${pr.repo}#${pr.number}: ${pr.title}`,
    `URL: ${pr.url}`,
    `Author: ${pr.author} · Branch: ${pr.headRefName} → ${pr.baseRefName} · State: ${pr.state}${pr.isDraft ? ' (draft)' : ''}`,
    pr.linearId ? `Linear issue (from the PR, unverified): ${pr.linearId}` : null,
    '',
    'PR description:',
    pr.body?.trim() ? pr.body.trim().slice(0, 6000) : '(empty)',
    '',
    `You run unattended for a one-off job: nobody will answer questions. Make reasonable assumptions and note them in the result.`,
    NO_LINEAR_WRITES.replace('issue-miner manages the issue', 'this job only reports'),
  ];
}

/**
 * One-off review of any PR (`issue-miner review <pr>`). Read-only: findings go
 * to a file, and on the PR only when the requester asked for `--comment`.
 */
export function buildJobReviewPrompt(pr: PromptPr, ctx: JobPromptContext = {}): string {
  const ref = `${pr.number} --repo ${pr.repo}`;
  return join([
    ...jobHeader(pr),
    '',
    `STAGE: JOB REVIEW`,
    ctx.workdir
      ? `WORKDIR: ${ctx.workdir} — a detached git worktree on the PR head. Read code there; diff: \`git -C ${ctx.workdir} diff origin/${pr.baseRefName}...HEAD\`. Do NOT commit, push or switch branches.`
      : `The PR is not checked out locally: read it with \`gh pr diff ${ref}\` and \`gh api\` file contents. Do not read the local workspace checkout as if it were the PR.`,
    `Review the PR with fresh eyes, against its description and linked issue.`,
    ctx.workdir ? CONVENTIONS : null,
    reviewSkillsLine(ctx.reviewSkills),
    ...reviewMethodLines(ctx.workdir ? 'the diff above' : `PR ${pr.number} --repo ${pr.repo}`),
    ...generatedPromptLines(ctx.reviewRules),
    ctx.comment
      ? `The requester asked for comments on the PR: post the summary with \`gh pr review ${ref} --comment --body-file <tmp>\` and each finding as an inline comment via \`gh api repos/${pr.repo}/pulls/${pr.number}/comments\`. Never approve or request changes.`
      : `Do NOT post anything on GitHub (no reviews, comments or labels): the result goes back to whoever asked.`,
    '',
    `When done, WRITE your findings to: ${ctx.reviewPath}`,
    ...reviewJsonLines(),
    `Also set "posted": true | false (whether you commented on the PR). Then exit.`,
  ]);
}

// Backwards-compat alias.
export const buildPrompt = buildCodingPrompt;

/** release-monitoring: one time-bound check of a fresh deploy; writes a verdict, changes nothing. */
export function buildReleaseCheckPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const rel = ctx.release ?? {};
  const stage = ctx.stageCfg ?? { name: rel.stage };
  const deploy: Partial<ReleaseDeploy> = rel.deploy ?? {};
  const previous = (rel.checks ?? []).map((c, i) => `- check ${i + 1} (${c.at.slice(11, 16)} UTC): ${c.verdict} — ${c.summary}`);
  return join([
    header(issue, ctx),
    '',
    `STAGE: RELEASE CHECK — ${stage.name}, check ${(ctx.checkIndex ?? 0) + 1} of ${ctx.checksTotal}`,
    unattendedLine(ctx),
    `The PR ${ctx.prUrl} was merged (merge commit ${rel.mergeSha}) and has been deployed to **${stage.name}**${rel.tag ? ` in release ${rel.tag}` : ''}.`,
    deploy.finishedAt ? `Deploy finished at ${deploy.finishedAt} (commit ${deploy.sha}); this check covers up to ${ctx.windowEnd}.` : null,
    deploy.jobs?.length ? `Deploy jobs:\n${deploy.jobs.map((j) => `- ${j.name}: ${j.url}`).join('\n')}` : null,
    ctx.monitorSkill
      ? `Follow the /${ctx.monitorSkill} skill (Skill tool) with arguments \`<project> ${ctx.prNumber ?? ''}\` for this ${stage.name} deploy — the pipeline is already confirmed green, start from the baseline. It describes production; for any other stage apply the same procedure to that stage's environment.`
      : `Check this ${stage.name} deploy for regressions: the new version actually runs everywhere (pods ready, no restarts, image of the deployed commit), migrations applied, and no new error types or error-rate change in logs / error tracking compared to before the deploy.`,
    stage.notes ? `About ${stage.name}: ${stage.notes}` : null,
    ctx.releaseNotes?.length ? `E2E QA was skipped for this PR as not worth it; check these risks here:\n${ctx.releaseNotes.map((n) => `- ${n}`).join('\n')}` : null,
    previous.length ? `Earlier checks of this deploy:\n${previous.join('\n')}\nFocus on what changed since the last one.` : null,
    `Read-only: do not deploy, roll back, restart, scale, edit data or open PRs. Do not wait or sleep: report what you see now.`,
    `Attribute carefully: only errors the change can cause (its files, endpoints, queues, migrations) count as a regression; pre-existing noise does not.`,
    `When done, WRITE ${ctx.releaseCheckPath} with this exact JSON shape:`,
    '```json',
    `{ "verdict": "ok" | "regression" | "inconclusive", "summary": "<one line>", "findings": ["<evidence: query/command, counts, links>"], "suspectedCause": "<file / change, when verdict is regression>" }`,
    '```',
    `"regression": the change broke something on ${stage.name}. "inconclusive": you could not check (no access, tool down) — say what is missing. Then exit.`,
  ]);
}

/** release-fixing: a draft PR that reverts (or fixes forward) a change that regressed after deploy. */
export function buildReleaseFixPrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const rel = ctx.release ?? {};
  const last: Partial<ReleaseCheck> = [...(rel.checks ?? [])].reverse().find((c) => c.verdict === 'regression') ?? rel.failure ?? {};
  return join([
    header(issue, ctx),
    '',
    ...worktreeLines(ctx),
    `STAGE: RELEASE FIX — the change regressed on ${rel.stage}`,
    unattendedLine(ctx),
    `The PR ${ctx.prUrl} (merge commit ${rel.mergeSha}) was deployed to ${rel.stage}${rel.tag ? ` in ${rel.tag}` : ''} and monitoring flagged a regression:`,
    last.summary ? `Summary: ${last.summary}` : null,
    last.findings?.length ? `Evidence:\n${last.findings.map((f) => `- ${f}`).join('\n')}` : null,
    last.suspectedCause ? `Suspected cause: ${last.suspectedCause}` : null,
    `Confirm the cause from the evidence and the merged diff (\`gh pr diff ${ctx.prUrl}\`). Then choose:`,
    `- a REVERT of the merge commit (\`git revert ${rel.mergeSha}\`) when the cause is the change and a fix is not small and obvious, or when the change cannot work as shipped;`,
    `- a FORWARD FIX when it is small, clearly correct and covered by a test.`,
    `Work on branch \`${ctx.branch}\` (already created from the latest default branch). Run the affected tests. Commit, push, and open the PR as a DRAFT (\`gh pr create --draft\`): title "revert: …" or "fix: …", body with the regression evidence, a link to ${ctx.prUrl}, and "Refs ${issue.identifier}". Write the body to a file and pass it with --body-file. Do not merge it.`,
    `When done, WRITE ${ctx.releaseFixPath} with: { "kind": "revert" | "fix", "prUrl": "<url>", "summary": "<one line>" }. Print the PR URL as the last line of your final message.`,
  ]);
}

/** pr-rebasing: resolve the conflicts of a rebase on the base branch, locally; issue-miner pushes. */
export function buildRebasePrompt(issue: PromptIssue, ctx: StageContext = {}): string {
  const rb = ctx.rebase ?? {};
  const base = rb.base ?? 'main';
  return join([
    header(issue, ctx),
    '',
    `WORKDIR: ${ctx.workdir ?? ctx.projectRel} — the PR's git worktree, on its branch. Work only there.`,
    `STAGE: REBASE  (the PR conflicts with ${base})`,
    unattendedLine(ctx),
    ctx.prUrl ? `PR: ${ctx.prUrl}` : null,
    `GitHub reports merge conflicts between this PR and \`${base}\`${rb.files?.length ? ` (${rb.files.join(', ')})` : ''}. Rebase it:`,
    rb.upstream
      ? `1. This branch is stacked: its own commits are those after ${rb.upstream.slice(0, 9)} (the ${rb.stackOf ?? 'blocker'} head it was built on). \`git fetch origin ${base}\` then \`git rebase --onto origin/${base} ${rb.upstream}\` — only this issue's commits move; the blocker's old commits are dropped (they are already in origin/${base}, possibly squashed).`
      : `1. \`git fetch origin ${base}\` then \`git rebase origin/${base}\`.`,
    `2. For each conflict, understand both sides first: what ${base} changed (\`git log -p origin/${base} -- <file>\` since the merge base) and what this PR changes. Keep both intents: never drop a change of ${base}, and re-apply this PR's change on top of it (renamed symbols, moved code, new arguments). Then \`git add\` and \`GIT_EDITOR=true git rebase --continue\`.`,
    `3. When the rebase is done, run the checks for what the conflicts touched (typecheck, lint, the affected unit tests). Fix what the rebase broke in a new commit.`,
    `Do NOT push: issue-miner checks the result and pushes it (with --force-with-lease). Do not merge ${base} into the branch, and do not squash or reword the PR's commits.`,
    `If a conflict needs a decision only a person can make, run \`git rebase --abort\` and start your final message with "CANNOT REBASE: <why>".`,
  ]);
}
