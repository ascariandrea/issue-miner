// Reconcile catching up on a release nobody followed: a deploy past its checks window passes unchecked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pastChecksWindow, CATCH_UP_GRACE_MIN, enterStage } from '../dist/lib/release.js';

test('pastChecksWindow: past the last check + grace only', () => {
  const now = Date.parse('2026-11-30T16:00:00Z');
  const minsAgo = (m) => new Date(now - m * 60_000).toISOString();
  assert.equal(pastChecksWindow(minsAgo(20), [0, 30], now), false, 'checks still due');
  assert.equal(pastChecksWindow(minsAgo(30 + CATCH_UP_GRACE_MIN - 1), [0, 30], now), false, 'inside the grace');
  assert.equal(pastChecksWindow(minsAgo(30 + CATCH_UP_GRACE_MIN + 1), [0, 30], now), true);
  assert.equal(pastChecksWindow(minsAgo(4 * 60), [0, 30], now), true, 'deployed hours ago');
  assert.equal(pastChecksWindow(minsAgo(CATCH_UP_GRACE_MIN + 1), [], now), true, 'no checks configured');
});

test('enterStage resets checksSkipped for the next stage', () => {
  assert.equal(enterStage({ name: 'production', trigger: 'release' }).checksSkipped, false);
});

test('describeRelease: next check in local time, "due now" once overdue', async () => {
  const { describeRelease } = await import('../dist/lib/release.js');
  const rel = { stage: 'production', tag: 'v1.106.0', phase: 'monitor', checks: [{}], nextCheckAt: '2026-11-30T15:58:07.000Z' };
  const cfg = { release: { checksAt: [0, 30] } };
  assert.equal(describeRelease(rel, cfg, Date.parse('2026-11-30T16:12:00Z')), 'production · v1.106.0 · check 2/2 due now');
  const local = new Date('2026-11-30T15:58:07Z').toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  assert.equal(describeRelease(rel, cfg, Date.parse('2026-11-30T15:00:00Z')), `production · v1.106.0 · check 2/2 at ${local}`);
});
