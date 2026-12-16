// Why each queued issue is (not) starting: blockers with their state, slots, paused projects, usage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-queue-why-'));
process.env.ISSUE_MINER_STATE_DIR = state;
const { explainQueue, describeWhy, pickLaunchable } = await import('../dist/lib/scheduler.js');
const { upsertLifecycle } = await import('../dist/lib/lifecycle.js');
const { dropTracked } = await import('../dist/lib/queue.js');

test('dropTracked removes queue entries of issues already tracked (stale queue from another watcher)', () => {
  const queue = { items: [{ identifier: 'ENG-1' }, { identifier: 'ENG-2' }, { identifier: 'ENG-3' }] };
  const tracked = new Set(['ENG-2']);
  const dropped = dropTracked(queue, (id) => tracked.has(id));
  assert.deepEqual(dropped.map((i) => i.identifier), ['ENG-2']);
  assert.deepEqual(queue.items.map((i) => i.identifier), ['ENG-1', 'ENG-3']);
  assert.deepEqual(dropTracked(queue, () => false), [], 'nothing tracked: queue unchanged');
  assert.equal(queue.items.length, 2);
});

const item = (id, extra = {}) => ({ identifier: id, projectRel: `p/${id}`, priority: 2, enqueuedAt: '2026-01-01T00:00:00Z', ...extra });

test('blockers carry their state; launch order, slots and holds are explained', () => {
  upsertLifecycle('ENG-1', { state: 'pr-open' });
  upsertLifecycle('ENG-2', { state: 'merged' });
  const items = [
    item('ENG-10', { blockedBy: ['ENG-1', 'ENG-2', 'ENG-3'], blockerStates: { 'ENG-3': { type: 'started', name: 'In Progress' } } }),
    item('ENG-11', { priority: 1 }),
    item('ENG-12'),
    item('ENG-13', { linearProject: { name: 'Frozen', status: 'paused' } }),
  ];
  const why = explainQueue(items, { maxConcurrent: 1, parallelPerProject: true });
  assert.deepEqual(why.map((e) => [e.item.identifier, e.order, e.status]), [
    ['ENG-11', 1, 'next'], ['ENG-10', 2, 'blocked'], ['ENG-12', 3, 'waiting-slot'], ['ENG-13', 4, 'project-paused'],
  ]);
  const blocked = why[1];
  assert.deepEqual(blocked.blockers, [
    { id: 'ENG-1', state: 'pr-open', cleared: false, stack: false, prUrl: null },
    { id: 'ENG-2', state: 'merged', cleared: true, stack: false, prUrl: null },
    { id: 'ENG-3', state: 'In Progress', cleared: false, stack: false, prUrl: null },
  ]);
  assert.equal(describeWhy(blocked), 'blocked by ENG-1 (pr-open), ENG-3 (In Progress)');
  assert.equal(describeWhy(why[3]), 'Linear project paused: Frozen');

  const held = explainQueue([item('ENG-12')], { maxConcurrent: 4, parallelPerProject: true, usageHold: '5h window at 93%' });
  assert.equal(describeWhy(held[0]), 'usage gate: 5h window at 93%');
});

test('pickLaunchable launches exactly the "next" items', () => {
  const items = [item('ENG-20'), item('ENG-21'), item('ENG-22', { blockedBy: ['ENG-1'] })];
  const { launchable, skipped } = pickLaunchable(items, { maxConcurrent: 1, parallelPerProject: true });
  assert.deepEqual(launchable.map((i) => i.identifier), ['ENG-20']);
  assert.deepEqual(skipped.map((s) => [s.item.identifier, s.reason]), [['ENG-21', 'no-slots'], ['ENG-22', 'blocked-by:ENG-1']]);
  assert.equal(pickLaunchable(items, { maxConcurrent: 4, parallelPerProject: true, usageHold: 'x' }).launchable.length, 0, 'usage gate holds all');
});

test('stacking: a blocker whose PR is open and QA-checked does not block; the queue says what it stacks on', () => {
  const STACK = { enabled: true, qaEnabled: true };
  upsertLifecycle('ENG-30', { state: 'pr-open', prUrl: 'https://github.com/acme/my/pull/30', repoTop: '/w/my', branch: 'feature/eng-30', qa: { verdict: 'PASS' } });
  upsertLifecycle('ENG-31', { state: 'pr-open', prUrl: 'https://github.com/acme/my/pull/31', repoTop: '/w/my', branch: 'feature/eng-31', qa: { verdict: 'RUNNING' } });
  upsertLifecycle('ENG-32', { state: 'pr-open', prUrl: 'https://github.com/acme/my/pull/32', repoTop: '/w/my', branch: 'feature/eng-32', qa: { verdict: 'PARTIAL' } });
  upsertLifecycle('ENG-33', { state: 'pr-open', prUrl: 'https://github.com/acme/api/pull/33', repoTop: '/w/api', branch: 'feature/eng-33', qa: { verdict: 'FAIL' } });

  const [ok] = explainQueue([item('ENG-40', { projectAbs: '/w/my/api', blockedBy: ['ENG-30'] })], { maxConcurrent: 4, parallelPerProject: true, stacking: STACK });
  assert.equal(ok.status, 'next');
  assert.equal(describeWhy(ok), 'next: a slot is free · stacks on ENG-30 (pr-open, QA PASS)');

  // QA still running, or failed: wait.
  const [qa] = explainQueue([item('ENG-41', { projectAbs: '/w/my', blockedBy: ['ENG-31'] })], { maxConcurrent: 4, parallelPerProject: true, stacking: STACK });
  assert.equal(describeWhy(qa), 'blocked by ENG-31 (pr-open, QA RUNNING)');
  const [fail] = explainQueue([item('ENG-42', { projectAbs: '/w/my', blockedBy: ['ENG-33'] })], { maxConcurrent: 4, parallelPerProject: true, stacking: STACK });
  assert.equal(fail.status, 'blocked');

  // Two same-repo branches to sit on: can't; other-repo ones are fine.
  const [two] = explainQueue([item('ENG-43', { projectAbs: '/w/my', blockedBy: ['ENG-30', 'ENG-32'] })], { maxConcurrent: 4, parallelPerProject: true, stacking: STACK });
  assert.match(describeWhy(two), /blocked by ENG-30 \(pr-open, QA PASS; can't stack on two branches\), ENG-32/);

  // Off, or QA off (any open PR will do).
  assert.equal(explainQueue([item('ENG-44', { blockedBy: ['ENG-30'] })], { maxConcurrent: 4, parallelPerProject: true }).at(0).status, 'blocked');
  assert.equal(explainQueue([item('ENG-45', { blockedBy: ['ENG-31'] })], { maxConcurrent: 4, parallelPerProject: true, stacking: { enabled: true, qaEnabled: false } }).at(0).status, 'next');

  const { launchable } = pickLaunchable([item('ENG-46', { projectAbs: '/w/my', blockedBy: ['ENG-30'] })], { maxConcurrent: 4, parallelPerProject: true, stacking: STACK });
  assert.deepEqual(launchable.map((i) => [i.identifier, i.stackIds]), [['ENG-46', ['ENG-30']]]);
});
