// Is E2E QA worth it: the briefing may answer "low-value" for a small, self-contained,
// well-tested change; Linear labels qa:required / qa:skip override the judgment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { qaLabelOverride, lowValueBrief, qaValueLines, lowValueComment } from '../lib/qa-value.js';
import { buildQaBriefPrompt, buildReleaseCheckPrompt } from '../lib/prompt.js';
import { setup, waitFor } from './helpers/e2e.mjs';

test('labels override the judgment', () => {
  assert.equal(qaLabelOverride(['Backend', 'QA:Required']), 'required');
  assert.equal(qaLabelOverride(['qa:skip']), 'skip');
  assert.equal(qaLabelOverride(['qa:skip', 'qa:required']), 'required', 'required wins');
  assert.equal(qaLabelOverride([]), null);
});

test('a low-value answer is normalized; anything else is not one', () => {
  assert.deepEqual(lowValueBrief({ mode: 'low-value', reason: ' sender only ', checks: ['digest from no-reply@example.com', ''], releaseNote: 'the mail provider accepts the sender' }),
    { reason: 'sender only', checks: ['digest from no-reply@example.com'], releaseNote: 'the mail provider accepts the sender' });
  assert.equal(lowValueBrief({ mode: 'low-value' }).reason, 'judged not worth an E2E run');
  assert.equal(lowValueBrief({ mode: 'brief', brief: 'x' }), null);
  assert.match(lowValueComment('ENG-1', lowValueBrief({ mode: 'low-value', reason: 'r', checks: ['c'], releaseNote: 'n' })), /not worth an end-to-end run[\s\S]*- c[\s\S]*after the deploy instead: n[\s\S]*qa:required/);
});

test('prompts: the core brief offers low-value; no lines when it is off', () => {
  const issue = { identifier: 'ENG-1', title: 't', description: 'd', url: 'u', labels: [], state: 'Todo' };
  const base = { prUrl: 'https://github.com/a/b/pull/1', qaBriefPath: '/tmp/b.json' };
  assert.match(buildQaBriefPrompt(issue, { ...base, qaValue: { lowValueSkip: true } }), /"mode": "brief" \| "skip" \| "low-value"/);
  assert.deepEqual(qaValueLines({ lowValueSkip: false }), []);
  const rel = buildReleaseCheckPrompt(issue, { release: { stage: 'staging', checks: [] }, checkIndex: 0, checksTotal: 2, releaseNotes: ['the mail provider accepts the sender'] });
  assert.match(rel, /E2E QA was skipped for this PR as not worth it; check these risks here:\n- the mail provider accepts the sender/);
});

test('e2e: a low-value briefing skips QA, readies the draft PR and hands the risk to the release check', async () => {
  const t = setup({ extraEnv: { FAKE_QA_BRIEF: JSON.stringify({ mode: 'low-value', reason: 'sender address only, unit-tested', checks: ['the digest is sent from the market sender'], releaseNote: 'the mail provider accepts the sender' }) } });
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' ? t.lifecycle() : null), 60_000, 'pr-open');
  assert.equal(lc.qa.verdict, 'SKIPPED');
  assert.equal(lc.qa.lowValue, true);
  assert.match(lc.qa.reason, /not worth an E2E run: sender address only/);
  assert.deepEqual(lc.releaseNotes, ['the mail provider accepts the sender']);
  assert.equal(lc.attention ?? null, null, 'nothing for you to do');
  assert.match(readFileSync(join(t.root, 'gh-ready'), 'utf8'), /pr ready/);
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /QA skipped, not worth an E2E run: sender address only, unit-tested · watched after the deploy: the mail provider accepts the sender/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('QA value: diff signals (code / tests / docs / UI) and the repo\'s QA track record', async () => {
  const { diffSignals, qaTrackRecord, testsOrDocsOnly, qaValueLines } = await import('../lib/qa-value.js');
  const files = ['api/src/booking.resolver.ts', 'api/test/booking.e2e-spec.ts', 'web/app/pages/b.vue', 'docs/booking.md', 'api/src/x.spec.ts'];
  const run = () => ({ status: 0, stdout: files.join('\n') + '\n' });
  const s = diffSignals('/w/my', 'origin/main', { uiPaths: { my: ['web/**', 'admin/**'] }, repoTop: '/w/my', run });
  assert.deepEqual(s.code, ['api/src/booking.resolver.ts', 'web/app/pages/b.vue']);
  assert.deepEqual(s.tests, ['api/test/booking.e2e-spec.ts', 'api/src/x.spec.ts']);
  assert.deepEqual(s.docs, ['docs/booking.md']);
  assert.deepEqual(s.ui, ['web/app/pages/b.vue']);
  assert.equal(diffSignals('/w/x', 'origin/main', { run }).ui, null, 'no uiPaths: unknown, not "none"');
  assert.equal(testsOrDocsOnly(s), false);
  assert.equal(testsOrDocsOnly({ files: ['a.test.ts', 'README.md'], code: [] }), true);
  assert.equal(diffSignals('/w/x', 'origin/main', { run: () => ({ status: 128, stdout: '' }) }), null);

  const lifecycle = {
    A: { repoTop: '/w/my', qa: { verdict: 'PASS' }, history: [{ state: 'qa-running' }] },
    B: { repoTop: '/w/my', qa: { verdict: 'PARTIAL' }, qaRound: 1, history: [{ state: 'qa-running' }, { state: 'qa-fixing' }, { state: 'qa-running' }] },
    C: { repoTop: '/w/my', qa: { verdict: 'SKIPPED' }, history: [{ state: 'qa-briefing' }] },
    D: { repoTop: '/w/booking', qa: { verdict: 'BLOCKED' }, history: [{ state: 'qa-running' }] },
  };
  assert.deepEqual(qaTrackRecord(lifecycle, 'my'), { runs: 2, fixed: 1, pass: 1, partial: 1, blocked: 0, skipped: 1 });

  const lines = qaValueLines({ signals: s, record: qaTrackRecord(lifecycle, 'my') }).join('\n');
  assert.match(lines, /2 code file\(s\), 2 test file\(s\), 1 doc file\(s\); UI code \(web \/ admin apps\): web\/app\/pages\/b\.vue/);
  assert.match(lines, /2 runs; it found something that needed a fix on 1/);
  assert.match(lines, /GraphQL contract change does NOT need E2E QA by itself/);
});

test('e2e: a PR that changes only tests skips QA without a briefing session', async () => {
  const t = setup({ extraEnv: { FAKE_CODING_FILE: 'src/feature.test.js' } });
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa ? t.lifecycle() : null), 60_000, 'pr-open with a QA verdict');
  assert.equal(lc.qa.verdict, 'SKIPPED');
  assert.ok(!t.stagesSeen().some((st) => st.startsWith('STAGE: QA BRIEFING')));
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
