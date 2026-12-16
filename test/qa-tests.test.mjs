// Per-test QA progress: Playwright results read from the run's stream-json log
// while it runs. Fixture cut from run 20261123-165015-qa-feature-eng-798-53169.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'qa-run-eng-798.events.jsonl');
const RUN_ID = '20261123-165015-qa-feature-eng-798-53169';
const state = mkdtempSync(join(tmpdir(), 'issue-miner-qa-tests-'));
const runs = mkdtempSync(join(tmpdir(), 'issue-miner-qa-runs-'));
process.env.ISSUE_MINER_STATE_DIR = state;
process.env.ISSUE_MINER_QA_RUNS_DIR = runs;
const { parsePlaywrightOutput, syncQaTests, formatTestCounts } = await import('../dist/lib/qa-tests.js');

const results = readFileSync(FIXTURE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .flatMap((e) => e.message.content).filter((b) => b.type === 'tool_result').map((b) => b.content);
const feed = () => {
  try { return readFileSync(join(state, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

test('a serial run that stops at a failure: passed before, failed, the rest did not run', () => {
  const { tests, counts } = parsePlaywrightOutput(results[0]);
  assert.deepEqual(counts, { failed: 1, 'did not run': 2, passed: 1 });
  assert.deepEqual(tests.map((t) => [t.title, t.status]), [
    ['1a. coupon create (percentage) + list + detail + applicable products count', 'passed'],
    ['1b. coupon product price range rule: min only, then min+max', 'failed'],
  ]);
});

test('a single passing test gets the run duration; output without a summary is unknown', () => {
  assert.deepEqual(parsePlaywrightOutput(results[2]).tests, [
    { file: 'tests/spec/admin/coupons-eng798/coupons.spec.ts', title: '1b. coupon product price range rule: min only, then min+max', status: 'passed', duration: '22.5s' },
  ]);
  assert.equal(parsePlaywrightOutput('Running 1 test using 1 worker\n[1/1] [chromium] › a.spec.ts:1:1 › x'), null);
});

test('syncing logs one event per change, keeps the failure as history, and is incremental', () => {
  const runDir = join(runs, RUN_ID);
  mkdirSync(runDir, { recursive: true });
  const qaLog = join(state, 'qa.log');
  writeFileSync(qaLog, `qa: qa-eng-798 ready\nQA run ${RUN_ID} started (env qa/ui)\n`);
  assert.equal(syncQaTests('ENG-798', join(state, 'missing.log')), null, 'no run yet');

  copyFileSync(FIXTURE, join(runDir, 'events.jsonl'));
  const st = syncQaTests('ENG-798', qaLog);
  assert.deepEqual(feed().map((e) => [e.id, e.type, e.msg]), [
    ['ENG-798', 'test', 'QA ✓ 1a. coupon create (percentage) + list + detail + applicable products count'],
    ['ENG-798', 'test', 'QA ✘ 1b. coupon product price range rule: min only, then min+max'],
    // the second failure of 1b is no change: no line
    ['ENG-798', 'test', 'QA ✘→✓ 1b. coupon product price range rule: min only, then min+max (22.5s)'],
    ['ENG-798', 'test', 'QA ✓ 1d. coupon settings update (max redemptions) persists'],
    ['ENG-798', 'test', 'QA ✘ 1e. coupon duplicate from list'],
  ]);
  assert.equal(formatTestCounts(st), 'tests 3✓ 1✘');
  assert.deepEqual(Object.keys(st.pending), ['toolu_fixture_running'], 'the running command waits for its result');

  // Nothing new: nothing logged. Then the running command finishes.
  syncQaTests('ENG-798', qaLog);
  assert.equal(feed().length, 5);
  const done = 'Running 1 test using 1 worker\n\u001b[1A\u001b[2K[1/1] [chromium] › tests/spec/admin/x.spec.ts:243:5 › 2a. giftcard create\n  1 passed (16.0s)\n';
  appendFileSync(join(runDir, 'events.jsonl'), `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture_running', content: done }] } })}\n`);
  const after = syncQaTests('ENG-798', qaLog);
  assert.equal(feed().at(-1).msg, 'QA ✓ 2a. giftcard create (16.0s)');
  assert.equal(formatTestCounts(after), 'tests 4✓ 1✘');
});
