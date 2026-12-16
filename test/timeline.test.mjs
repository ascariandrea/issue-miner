// TUI Active-tab timeline: spans per stage from state events, clipped to the window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline, rowCells, peakParallel } from '../dist/lib/timeline.js';

const now = Date.parse('2026-11-17T12:00:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();
const st = (id, min, to) => ({ at: at(min), id, type: 'state', to });
const launch = (id, min) => ({ at: at(min), id, type: 'launch', msg: 'session started' });
// A working stage whose session started with it: state change + launch.
const run = (id, min, to) => [st(id, min, to), launch(id, min)];

test('spans per working stage, waiting states are gaps, live issue runs to now', () => {
  const events = [...run('A', 50, 'coding'), ...run('A', 30, 'reviewing'), st('A', 20, 'pr-open'), ...run('A', 10, 'qa-running'),
    ...run('B', 120, 'coding'), st('B', 90, 'pr-open')];
  const rows = buildTimeline({ events, now, windowMs: 3_600_000, liveIds: new Set(['A']) });
  assert.deepEqual(rows.map((r) => r.id), ['A'], 'B ended before the window');
  assert.deepEqual(rows[0].spans.map((s) => [s.stage, (now - s.from) / 60_000, (now - s.to) / 60_000]),
    [['coding', 50, 30], ['reviewing', 30, 20], ['qa-running', 10, 0]]);
  assert.equal(rows[0].running, true);
});

test('a working state with no process ends at its last event (orphan, not running)', () => {
  const events = [...run('C', 40, 'coding'), { at: at(39), id: 'C', type: 'info', msg: 'last sign of life' }];
  const [row] = buildTimeline({ events, now, liveIds: new Set() });
  assert.equal(row.running, false);
  assert.equal((now - row.spans[0].to) / 60_000, 39);
});

test('cells and peak', () => {
  const spans = [{ stage: 'coding', from: now - 3_600_000, to: now - 1_800_000 }];
  assert.deepEqual(rowCells(spans, { now, windowMs: 3_600_000, width: 4 }), [{ stage: 'coding', n: 2 }, { stage: null, n: 2 }]);
  const rows = buildTimeline({ events: [...run('A', 30, 'coding'), ...run('B', 20, 'coding'), st('B', 5, 'pr-open')], now, liveIds: new Set(['A']) });
  assert.equal(peakParallel(rows), 2);
});

test('a stage held for a slot or by the usage gate draws nothing until its session starts', () => {
  // Coding entered 50 min ago, held; its session started 4 min ago. Reviewing entered and never launched.
  const events = [st('H', 50, 'coding'), launch('H', 4), st('N', 30, 'reviewing'),
    // a launch logged a moment before its state change (QA env creation) still counts
    { at: new Date(now - 10 * 60_000 - 1_000).toISOString(), id: 'Q', type: 'launch' }, st('Q', 10, 'qa-provisioning')];
  const rows = buildTimeline({ events, now, liveIds: new Set(['H', 'N', 'Q']) });
  const h = rows.find((r) => r.id === 'H');
  assert.deepEqual(h.spans.map((x) => [x.stage, (now - x.from) / 60_000, (now - x.to) / 60_000]), [['coding', 4, 0]]);
  assert.equal(rows.find((r) => r.id === 'N'), undefined, 'nothing ran');
  assert.equal((now - rows.find((r) => r.id === 'Q').spans[0].from) / 60_000, 10);
});

test('a session that failed ("needs you", same state) ends its bar; a relaunch starts a new one', () => {
  const events = [...run('F', 50, 'coding'), { at: at(40), id: 'F', type: 'attention', msg: 'the coding session exited with code 1' }, launch('F', 10)];
  const [row] = buildTimeline({ events, now, liveIds: new Set(['F']) });
  assert.deepEqual(row.spans.map((x) => [(now - x.from) / 60_000, (now - x.to) / 60_000]), [[50, 40], [10, 0]]);
});

test('job labels: the start time tells apart jobs on the same PR', async () => {
  const { jobLabels } = await import('../dist/lib/jobs.js');
  const at = (h, m, s = 0) => new Date(2026, 10, 18, h, m, s).toISOString();
  const labels = jobLabels([
    { id: 'job-qa-api-772-aaa', createdAt: at(15, 11) },
    { id: 'job-qa-api-772-bbb', createdAt: at(15, 19) },
    { id: 'job-review-web-9-ccc', createdAt: at(15, 0, 5) },
    { id: 'job-review-web-9-ddd', createdAt: at(15, 0, 40) },
    { id: 'job-qa-payments-1-eee', createdAt: at(9, 0) },
  ]);
  assert.equal(labels.get('job-qa-api-772-aaa'), 'qa api#772 15:11');
  assert.equal(labels.get('job-qa-api-772-bbb'), 'qa api#772 15:19');
  assert.equal(labels.get('job-review-web-9-ccc'), 'review web#9 15:00:05');
  assert.equal(labels.get('job-qa-payments-1-eee'), 'qa payments#1');
});
