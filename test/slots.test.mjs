// Fair slots: issues waiting for a concurrency slot are served oldest first, and a scoped
// watch says why an issue it follows is not moving.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotWaiters, yieldTarget, waitedSince, lifecycleWaitReason, YIELDING_TAGS } from '../dist/lib/slots.js';

const STAGES = new Set(['coding', 'reviewing', 'fixing', 'release-monitoring']);
const lc = (state, since, extra = {}) => ({ state, awaitingSlot: true, awaitingSince: since, ...extra });

test('waiters: oldest first; running, paused, off-slot and release checks are not in line', () => {
  const lifecycle = {
    'E-3': lc('coding', '2026-12-01T10:07:18Z'),
    'E-1': lc('coding', '2026-12-01T10:07:13Z'),
    'E-2': lc('reviewing', null, { history: [{ state: 'reviewing', at: '2026-12-01T10:07:15Z' }] }),
    'E-4': lc('coding', '2026-12-01T09:00:00Z'), // running
    'E-5': lc('coding', '2026-12-01T09:00:00Z'), // paused
    'E-6': lc('release-monitoring', '2026-12-01T08:00:00Z'),
    'E-7': { state: 'coding', awaitingSlot: false },
    'E-8': lc('pr-open', '2026-12-01T08:00:00Z'),
  };
  const w = slotWaiters(lifecycle, { activeIds: new Set(['E-4']), agentStages: STAGES, isPaused: (id) => id === 'E-5' });
  assert.deepEqual(w.map((x) => x.id), ['E-1', 'E-2', 'E-3']);
  assert.equal(waitedSince(lifecycle['E-2']), '2026-12-01T10:07:15Z', 'falls back to when it entered its state');
  assert.equal(yieldTarget('E-1', w).id, 'E-2', 'never yields to itself');
  assert.equal(yieldTarget('E-9', w).id, 'E-1');
  assert.equal(yieldTarget('E-9', []), null);
  assert.ok(YIELDING_TAGS.has('on-exit') && !YIELDING_TAGS.has('start'), 'a manual start never yields');
});

test('wait reason: usage gate, or the full slots with who holds them and the place in line', () => {
  const active = [{ identifier: 'E-4', stage: 'reviewing' }, { identifier: 'E-9', stage: 'release-monitoring', offSlot: true }];
  const waiters = [{ id: 'E-1' }, { id: 'E-3' }];
  assert.equal(lifecycleWaitReason('E-3', lc('coding'), { active, maxConcurrent: 1, waiters }),
    'E-3 coding waits for a slot (1/1: E-4 reviewing) · #2 of 2 in line');
  assert.match(lifecycleWaitReason('E-3', lc('coding'), { gateReason: '5h window at 96%', active, maxConcurrent: 1 }), /held by the usage gate \(5h window at 96%\)/);
  assert.equal(lifecycleWaitReason('E-3', { state: 'coding' }, { active, maxConcurrent: 1 }), null, 'not waiting');
});
