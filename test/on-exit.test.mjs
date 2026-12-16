// The on-exit state machine: every stage handler has its moves listed in TRANSITIONS, every
// listed state exists, and a move the table does not list is caught.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ON_EXIT_HANDLERS, TRANSITIONS, allowedTransition, checkTransition } from '../dist/lib/on-exit.js';
import { defaultNext } from '../dist/lib/lifecycle.js';

test('every on-exit handler has its moves in TRANSITIONS, and vice versa', () => {
  assert.deepEqual(Object.keys(ON_EXIT_HANDLERS).sort(), Object.keys(TRANSITIONS).sort());
});

test('every state TRANSITIONS names is a lifecycle state', () => {
  const known = (s) => defaultNext(s) !== s || ['merged', 'released', 'release-failed', 'closed', 'done', 'aborted', 'on-hold', 'failed', 'pr-open', 'qa-running', 'qa-provisioning', 'release-waiting', 'awaiting-approval', 'planning'].includes(s);
  for (const [from, list] of Object.entries(TRANSITIONS)) {
    assert.ok(known(from), `unknown stage ${from}`);
    for (const t of list) {
      assert.ok(known(t.to), `${from} → unknown state ${t.to}`);
      assert.ok(t.when?.length > 5, `${from} → ${t.to} says when`);
    }
  }
});

test('checkTransition: listed moves pass; others throw under strict, are kept otherwise', () => {
  assert.equal(allowedTransition('coding', 'reviewing'), true);
  assert.equal(allowedTransition('coding', 'pr-open'), false);
  assert.equal(allowedTransition('qa-running', 'qa-running'), true, 'no handler: the state stays');
  const prev = process.env.ISSUE_MINER_STRICT_MACHINE;
  process.env.ISSUE_MINER_STRICT_MACHINE = '1';
  assert.throws(() => checkTransition('ENG-1', 'coding', 'pr-open'), /unexpected transition coding → pr-open/);
  assert.equal(checkTransition('ENG-1', 'reviewing', 'fixing'), 'fixing');
  if (prev === undefined) delete process.env.ISSUE_MINER_STRICT_MACHINE; else process.env.ISSUE_MINER_STRICT_MACHINE = prev;
});
