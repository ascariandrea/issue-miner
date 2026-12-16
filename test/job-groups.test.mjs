// Jobs tab: runs of the same PR and kind grouped under the newest one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupJobRuns } from '../dist/lib/jobs.js';

test('groupJobRuns: newest group first, newest run heads it, older runs follow as children', () => {
  const j = (id, at) => ({ id, createdAt: `2026-11-27T${at}:00.000Z` });
  const rows = groupJobRuns([
    j('job-qa-my-913-aaa', '13:56'),
    j('job-qa-my-908-bbb', '10:01'),
    j('job-qa-my-913-ccc', '15:00'),
    j('job-review-my-913-ddd', '14:00'), // same PR, other kind: its own group
  ]);
  assert.deepEqual(rows.map((r) => [r.id, r.child, r.run, r.runs]), [
    ['job-qa-my-913-ccc', false, 2, 2],
    ['job-qa-my-913-aaa', true, 1, undefined],
    ['job-review-my-913-ddd', false, 1, 1],
    ['job-qa-my-908-bbb', false, 1, 1],
  ]);
});
