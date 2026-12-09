// Review at handoff and self-checks: the repo's review skill (an orchestrator alone, not every
// *-review skill), checked to have run; a final review on the PR before it is marked ready;
// the coding agent checks its work against the repo's checklists; missed findings feed back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planReviewSkills, skillsCalled, missingSkills } from '../lib/review-skills.js';
import { buildCodingPrompt, buildFinalReviewPrompt, buildFixPrompt, buildReviewPrompt, selfCheckLines } from '../lib/prompt.js';
import { setup, waitFor, sh } from './helpers/e2e.mjs';

const issue = { identifier: 'ENG-1', title: 't', description: 'd', url: 'u', labels: [], state: 'Todo' };

test('review skills: the orchestrator alone runs; the others are checklists; config overrides', () => {
  const top = mkdtempSync(join(tmpdir(), 'im-skills-'));
  const skill = (n, body) => { mkdirSync(join(top, '.claude', 'skills', n), { recursive: true }); writeFileSync(join(top, '.claude', 'skills', n, 'SKILL.md'), body); };
  skill('wr-review', 'Routes the diff to the reviewer agents in .claude/agents/ and merges their findings.');
  skill('api-pr-review', 'Checklist for api/.');
  skill('graphql-schema-review', 'Checklist for the schema.');
  const found = ['api-pr-review', 'graphql-schema-review', 'wr-review'];
  assert.deepEqual(planReviewSkills(top, found), { run: ['wr-review'], checklists: ['api-pr-review', 'graphql-schema-review'] });
  assert.deepEqual(planReviewSkills(top, ['api-pr-review']).run, ['api-pr-review'], 'no orchestrator: every review skill');
  const repo = top.split('/').pop();
  assert.deepEqual(planReviewSkills(top, found, { skills: { [repo]: ['api-pr-review', 'wr-review'] } }).run, ['api-pr-review', 'wr-review']);
  const log = join(top, 's.log');
  writeFileSync(log, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"wr-review","args":"branch"}}]}}\n`);
  assert.deepEqual(skillsCalled(log), ['wr-review']);
  assert.deepEqual(missingSkills(['wr-review', 'code-review'], log), ['code-review']);
  rmSync(top, { recursive: true, force: true });
});

test('prompts: coding checks its own work; the final review runs the required skill on the PR; final fixes push', () => {
  const ctx = { projectRel: 'my', reviewPath: '/tmp/r.json', checklistSkills: ['api-pr-review'], missedLines: ['Known misses in my: …', '- the generated API doc was edited by hand'] };
  const coding = buildCodingPrompt(issue, ctx);
  assert.match(coding, /check your own work the way the reviewer will/);
  assert.match(coding, /\.claude\/skills\/api-pr-review\/SKILL\.md/);
  assert.match(coding, /lint, typecheck and unit tests/);
  assert.match(coding, /the generated API doc was edited by hand/);
  const final = buildFinalReviewPrompt(issue, { ...ctx, prUrl: 'https://github.com/a/my/pull/1', reviewSkills: ['wr-review'], qaVerdict: 'PASS' });
  assert.match(final, /STAGE: FINAL REVIEW/);
  assert.match(final, /Required: run this repo's review skill \/wr-review/);
  assert.match(final, /do not drop, merge away or downgrade one/);
  assert.match(final, /pull --ff-only/);
  assert.match(final, /"round": "final"/);
  assert.match(buildFinalReviewPrompt(issue, { ...ctx, prUrl: 'u' }), /skill "code-review", args "high"/, 'no repo skill: /code-review high');
  assert.match(buildFixPrompt(issue, { ...ctx, pushFixes: true }), /The PR is open: push the fixes/);
  assert.match(buildFixPrompt(issue, ctx), /Do NOT push/);
  assert.equal(selfCheckLines({}).some((l) => /AGENTS\.md \/ CLAUDE\.md and the docs/.test(l)), true, 'no checklists: the repo rules');
});

test('e2e: QA passes → final review finds something → fix pushed → follow-up check → PR ready', async () => {
  const t = setup({ extraEnv: { FAKE_QA_VERDICT: 'PASS', FAKE_FINAL_FINDING: '1' } });
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().finalRound === 1 ? t.lifecycle() : null), 60_000, 'pr-open after the final fix round');
  const states = lc.history.map((h) => h.state);
  assert.deepEqual(states.slice(states.indexOf('qa-running')), ['qa-running', 'final-reviewing', 'final-fixing', 'final-reviewing', 'pr-open']);
  const seen = t.stagesSeen();
  assert.ok(seen.includes('STAGE: FINAL REVIEW  (before the PR goes to the developer)'));
  assert.ok(seen.includes('STAGE: FIX  (round 0)'));
  assert.match(readFileSync(join(t.root, 'all-prompts.txt'), 'utf8'), /The PR is open: push the fixes/);
  assert.equal(lc.attention ?? null, null);
  assert.match(readFileSync(join(t.root, 'gh-ready'), 'utf8'), /pr ready/, 'marked ready only after the final review');
  const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
  assert.match(events, /final review: 1 to fix \(0 blocking\) → fixing and pushing/);
  assert.match(events, /final review: clean — handing the PR over/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('e2e: a review that skipped the repo\'s required review skill runs once more', async () => {
  const t = setup({ extraConfig: { qa: { enabled: false } } });
  // The repo ships a review skill (on origin/main, so the issue's worktree has it).
  mkdirSync(join(t.demo, '.claude', 'skills', 'demo-review'), { recursive: true });
  writeFileSync(join(t.demo, '.claude', 'skills', 'demo-review', 'SKILL.md'), '---\nname: demo-review\n---\nChecklist.\n');
  sh(t.demo, 'git', ['add', '.']);
  sh(t.demo, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'review skill']);
  sh(t.demo, 'git', ['push', '-q', 'origin', 'main']);
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'pr-open');
  const reviews = t.stagesSeen().filter((s) => s.startsWith('STAGE: REVIEW  (round 0)'));
  assert.equal(reviews.length, 2, 'reviewed again once, then went on');
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /review: required skill\(s\) not run \(\/demo-review\) — reviewing again/);
  assert.match(readFileSync(join(t.root, 'all-prompts.txt'), 'utf8'), /Required: run this repo's review skill \/demo-review/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('missed findings: recorded per repo, listed, fed to the prompts; learn drafts the rules', async () => {
  const t = setup({ extraEnv: { FAKE_QA_VERDICT: 'PASS' } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'pr-open');
  const out = t.cli('missed', 'ENG-1', 'the generated API doc was edited by hand');
  assert.match(out, /Recorded for demo \(ENG-1\)\. 1 not yet turned into rules/);
  assert.match(t.cli('missed'), /demo\s+ENG-1\s+new\s+the generated API doc was edited by hand/);
  const learn = t.cli('learn', 'demo', '--dry-run');
  assert.match(learn, /a developer still found these problems/);
  assert.match(learn, /- the generated API doc was edited by hand \(https:\/\/github\.com\/acme\/demo\/pull\/1, ENG-1\)/);
  assert.match(learn, /open a DRAFT PR/);
  const { missedPromptLines } = await import('../lib/missed.js');
  assert.equal(typeof missedPromptLines, 'function');
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('first review: the repo review skill alone, no /code-review on top; /code-review without one', () => {
  const ctx = { projectRel: 'my', reviewPath: '/tmp/r.json' };
  const withSkill = buildReviewPrompt(issue, { ...ctx, reviewSkills: ['wr-review'] });
  assert.match(withSkill, /Required: run this repo's review skill \/wr-review/);
  assert.match(withSkill, /do NOT also run the \/code-review skill/);
  assert.doesNotMatch(withSkill, /skill "code-review", args "high"/);
  assert.doesNotMatch(withSkill, /do not delegate the review to another agent/, 'the repo skill delegates to its reviewer agents');
  const without = buildReviewPrompt(issue, ctx);
  assert.match(without, /skill "code-review", args "high"/);
});
