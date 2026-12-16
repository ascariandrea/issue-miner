// Review grading: a bug graded "blocking" always sends the work back, and the
// review prompts carry the rubric instead of delegating to a coding sub-agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewBlocks, fixableIssues, humanIssues } from '../dist/lib/reviews.js';
import { buildReviewPrompt, buildJobReviewPrompt } from '../dist/lib/prompt.js';

test('reviewBlocks: blocking and should-fix get a fix round, nits and needs-a-person do not', () => {
  assert.equal(reviewBlocks(null), true);
  assert.equal(reviewBlocks({ hasIssues: false, severity: 'none', issues: [] }), false);
  assert.equal(reviewBlocks({ hasIssues: false, issues: [{ severity: 'nit', problem: 'naming' }] }), false);
  assert.equal(reviewBlocks({ hasIssues: false, issues: [{ severity: 'should-fix', problem: 'swallowed error' }] }), true, 'reviewer flag is overruled');
  assert.equal(reviewBlocks({ hasIssues: true, issues: [{ severity: 'blocking', needsHuman: true, problem: 'seal the secret' }] }), false, 'only a person can fix it');
  // Older, ungraded shape: hasIssues / severity decide.
  assert.equal(reviewBlocks({ hasIssues: false, severity: 'blocking', issues: [{ problem: 'x' }] }), true);
  assert.equal(reviewBlocks({ hasIssues: true, issues: [] }), true);
  const r = { issues: [{ severity: 'blocking' }, { severity: 'should-fix', needsHuman: true }, { severity: 'nit', needsHuman: true }] };
  assert.equal(fixableIssues(r).length, 1);
  assert.equal(humanIssues(r).length, 1);
});

test('review prompts use /code-review, grade per issue and never delegate', () => {
  const issue = { identifier: 'ENG-1', title: 't', description: 'd', url: 'u', labels: [], state: 'Todo' };
  const lifecycle = buildReviewPrompt(issue, { projectRel: 'booking', agent: 'booking', reviewPath: '/tmp/r.json' });
  const job = buildJobReviewPrompt(
    { repo: 'acme/booking', number: 1, url: 'u', title: 't', author: 'a', headRefName: 'h', baseRefName: 'main', state: 'OPEN' },
    { reviewPath: '/tmp/j.json' },
  );
  for (const p of [lifecycle, job]) {
    assert.match(p, /skill "code-review", args "high"/);
    assert.match(p, /When unsure, pick the higher grade/);
    assert.match(p, /\.on\('error', \(\) => undefined\)/);
    assert.match(p, /"severity": "blocking" \| "should-fix" \| "nit", "needsHuman": false/);
    assert.match(p, /do not delegate the review/);
    assert.doesNotMatch(p, /Delegate to the/);
    assert.doesNotMatch(p, /Minor nits = hasIssues=false/);
  }
});
