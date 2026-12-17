// The self-review fix-round cap: a review that still has findings when the rounds are used up
// opens the PR with them, and says so in the event feed (not only on the console).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'im-cap-'));
mkdirSync(join(state, 'reviews'), { recursive: true });
process.env.ISSUE_MINER_STATE_DIR = state;
process.env.ISSUE_MINER_NO_NOTIFY = '1';

test('reviewing at the fix-round cap: opens the PR, keeps the review open, logs the findings left', async () => {
  const { ON_EXIT_HANDLERS } = await import('../dist/lib/on-exit.js');
  const { writeReview } = await import('../dist/lib/reviews.js');
  writeReview('ENG-9', {
    identifier: 'ENG-9', round: 2, hasIssues: true, severity: 'should-fix', summary: 's',
    issues: [{ severity: 'should-fix', file: 'a.ts', line: 1, problem: 'tour id not checked as a UUID', suggestion: 'check it' }],
  });
  const patch = {};
  const res = await ON_EXIT_HANDLERS.reviewing({
    identifier: 'ENG-9', lc: { state: 'reviewing' }, cfg: { maxFixRounds: 2, review: {} }, patch, fixRound: 2, next: 'opening-pr', deps: {},
  });
  assert.equal(res.next, 'opening-pr');
  assert.equal(patch.reviewOpen, true);
  const events = readFileSync(join(state, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.id === 'ENG-9' && /1 finding\(s\) left open, fix-round cap reached \(2\/2\)/.test(e.msg)), JSON.stringify(events));
});
