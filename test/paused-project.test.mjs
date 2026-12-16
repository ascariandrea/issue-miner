// Issues of a paused Linear project stay in the queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ISSUE_MINER_STATE_DIR = mkdtempSync(join(tmpdir(), 'issue-miner-paused-'));
const { pickLaunchable } = await import('../dist/lib/scheduler.js');
const { takeNext } = await import('../dist/lib/queue.js');

const item = (identifier, status, priority = 2, statusName = null) => ({
  identifier, priority, projectRel: `repo/${identifier}`, enqueuedAt: '2026-11-18T10:00:00Z',
  linearProject: status ? { id: `p-${status}`, name: `Project ${status}`, status, statusName } : null,
});

test('the scheduler holds issues of a paused project and starts the rest', () => {
  const { launchable, skipped } = pickLaunchable([item('ENG-1', 'paused', 1), item('ENG-2', 'started'), item('ENG-3', null)], { maxConcurrent: 4, parallelPerProject: true });
  assert.deepEqual(launchable.map((i) => i.identifier), ['ENG-2', 'ENG-3']);
  assert.deepEqual(skipped.map((s) => [s.item.identifier, s.reason]), [['ENG-1', 'project-paused:Project paused']]);
});

test('start without an ID skips queued issues of a paused project', () => {
  assert.equal(takeNext({ items: [item('ENG-1', 'paused'), item('ENG-2', 'planned')] }).identifier, 'ENG-2');
  assert.equal(takeNext({ items: [item('ENG-1', 'paused')] }), null);
});

test('a custom status named "Paused" counts (Acme: type backlog)', () => {
  const { launchable, skipped } = pickLaunchable([item('ENG-798', 'backlog', 2, 'Paused'), item('ENG-693', 'backlog', 2, 'Backlog')], { maxConcurrent: 4, parallelPerProject: true });
  assert.deepEqual(launchable.map((i) => i.identifier), ['ENG-693']);
  assert.equal(skipped[0].item.identifier, 'ENG-798');
});
