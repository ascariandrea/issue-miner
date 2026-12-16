// Handoff outcomes for `watch --only … --until` and `wait`: when an issue needs no more
// watching, and the one exit code a waiting caller gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueOutcome, untilReached, exitCodeFor, resultLine, EXIT } from '../dist/lib/handoff.js';

const lc = (state, extra = {}) => ({ state, prUrl: 'https://github.com/acme/demo/pull/1', ...extra });

test('outcomes: finished, PR ready, needs you, gave up; nothing while something still moves', () => {
  assert.equal(issueOutcome('E-1', lc('merged')).kind, 'finished');
  assert.equal(issueOutcome('E-1', lc('release-waiting', { release: { phase: 'tag' } })).kind, 'finished');
  assert.equal(issueOutcome('E-1', lc('release-waiting', { release: { phase: 'deploy' } })), null);
  assert.equal(issueOutcome('E-1', lc('pr-open', { qa: { verdict: 'PARTIAL' } })).kind, 'pr-ready');
  assert.match(issueOutcome('E-1', lc('pr-open', { qa: { verdict: 'PARTIAL' } })).line, /QA PARTIAL/);
  assert.equal(issueOutcome('E-1', lc('pr-open', { attention: 'QA blocked' })).kind, 'needs-you');
  assert.equal(issueOutcome('E-1', lc('on-hold')).kind, 'needs-you');
  assert.equal(issueOutcome('E-1', lc('awaiting-approval')).kind, 'needs-you');
  assert.equal(issueOutcome('E-1', lc('aborted')).kind, 'gave-up');
  assert.equal(issueOutcome('E-1', lc('closed')).kind, 'gave-up');
  assert.equal(issueOutcome('E-1', lc('pr-open'), { busy: true }), null, 'a session (QA report) still runs');
  assert.equal(issueOutcome('E-1', lc('qa-running')), null);
  assert.equal(issueOutcome('E-1', lc('coding')), null);
  assert.equal(issueOutcome('E-1', null), null);
});

test('until: handoff, merged, or a state (reached, or handed off before it)', () => {
  assert.equal(untilReached('E-1', lc('pr-open'), 'merged'), null, 'PR ready is not merged');
  assert.equal(untilReached('E-1', lc('on-hold'), 'merged').kind, 'needs-you', 'stuck stops even --until merged');
  assert.equal(untilReached('E-1', lc('merged'), 'merged').kind, 'finished');
  assert.ok(untilReached('E-1', lc('qa-running'), 'qa-running'), 'state reached');
  assert.equal(untilReached('E-1', lc('coding'), 'pr-open'), null);
  assert.equal(untilReached('E-1', lc('on-hold'), 'pr-open').kind, 'needs-you', 'will not get there without you');
});

test('exit code: the most urgent outcome wins', () => {
  assert.equal(exitCodeFor([{ kind: 'finished' }]), 0);
  assert.equal(exitCodeFor([{ kind: 'finished' }, { kind: 'pr-ready' }]), 10);
  assert.equal(exitCodeFor([{ kind: 'pr-ready' }, { kind: 'needs-you' }, { kind: 'gave-up' }]), 11);
  assert.equal(exitCodeFor([{ kind: 'gave-up' }, { kind: 'finished' }]), 12);
  assert.equal(exitCodeFor([{ kind: 'reached' }]), 0);
  assert.equal(EXIT.timeout, 124);
  assert.equal(resultLine('E-1', lc('pr-open', { qa: { verdict: 'PASS' } }), { kind: 'pr-ready' }), 'RESULT E-1 pr-ready state=pr-open pr=https://github.com/acme/demo/pull/1 qa=PASS');
});
