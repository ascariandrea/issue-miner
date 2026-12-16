// Claude plan usage (5h / 7d windows) from session logs and the claude-statusbar cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-usage-'));
const statusbar = mkdtempSync(join(tmpdir(), 'issue-miner-statusbar-'));
process.env.ISSUE_MINER_STATE_DIR = state;
process.env.ISSUE_MINER_STATUSBAR_CACHE = statusbar;
const { readUsage, usageParts, usageTone } = await import('../dist/lib/usage.js');

const NOW = 1_800_000_000_000;
const event = (five, seven, status = 'allowed') => `${JSON.stringify({
  type: 'rate_limit_event',
  rate_limit_info: { status, unifiedWindows: {
    five_hour: { utilization: five, resetsAt: NOW / 1000 + 3600, status },
    seven_day: { utilization: seven, resetsAt: NOW / 1000 + 86400 * 2, status: 'allowed' },
  } },
})}\n`;

test('nothing observed: null', () => {
  assert.equal(readUsage({ now: NOW }), null);
  assert.equal(usageParts(null), null);
});

test('session logs: the newest rate_limit_event of the newest log, read incrementally', () => {
  mkdirSync(join(state, 'logs'), { recursive: true });
  const log = join(state, 'logs', 'ENG-1-x.log');
  writeFileSync(log, `{"type":"system"}\n${event(0.2, 0.5)}{"type":"assistant"}\n`);
  utimesSync(log, NOW / 1000 - 60, NOW / 1000 - 60);
  let u = readUsage({ now: NOW });
  assert.equal(u.source, 'sessions');
  assert.deepEqual([u.fiveHour.pct, u.sevenDay.pct], [20, 50]);

  appendFileSync(log, event(0.93, 0.51, 'allowed_warning'));
  utimesSync(log, NOW / 1000 - 30, NOW / 1000 - 30);
  u = readUsage({ now: NOW });
  assert.deepEqual([u.fiveHour.pct, u.sevenDay.pct], [93, 51]);
  assert.equal(usageTone(u.fiveHour), 'red');
  assert.equal(usageTone(u.sevenDay), 'green');
  assert.deepEqual(usageParts(u, { now: NOW }), {
    windows: [{ label: '5h', text: '93% ↻1h00', tone: 'red' }, { label: '7d', text: '51% ↻2d0h', tone: 'green' }],
    age: 'as of 30s ago',
    source: 'sessions',
  });
});

test('the claude-statusbar cache wins when it is fresher; a window past its reset reads 0%', () => {
  writeFileSync(join(statusbar, 'abc.json'), JSON.stringify({
    ts: NOW / 1000 - 5,
    rate_limits: { five_hour: { used_percentage: 75, resets_at: NOW / 1000 - 1 }, seven_day: { used_percentage: 60, resets_at: NOW / 1000 + 600 } },
  }));
  const u = readUsage({ now: NOW });
  assert.equal(u.source, 'claude-statusbar');
  assert.equal(u.fiveHour.pct, 0, 'the 5h window already reset');
  assert.equal(u.sevenDay.pct, 60);
  assert.equal(usageTone({ pct: 72 }), 'yellow');
  assert.equal(usageTone({ pct: 10, status: 'rejected' }), 'red');
});

test('usageGate: holds at the thresholds or on a rejected window, says until when; no data or disabled → go', async () => {
  const { usageGate } = await import('../dist/lib/usage.js');
  const cfg = { enabled: true, fiveHour: 90, sevenDay: 95 };
  const w = (pct, status = 'allowed') => ({ pct, resetsAt: NOW / 1000 + 3600, status });
  assert.equal(usageGate(cfg, { usage: null, now: NOW }), null);
  assert.equal(usageGate(cfg, { usage: { fiveHour: w(89), sevenDay: w(94) }, now: NOW }), null);
  const held = usageGate(cfg, { usage: { fiveHour: w(90), sevenDay: w(10) }, now: NOW });
  assert.match(held.reason, /^5h window at 90% \(limit 90%\) until \d\d:\d\d$/);
  assert.equal(held.resumesAt, NOW + 3_600_000);
  assert.match(usageGate(cfg, { usage: { fiveHour: w(5), sevenDay: w(96) }, now: NOW }).reason, /^7d window at 96%/);
  assert.match(usageGate(cfg, { usage: { fiveHour: w(40, 'rejected'), sevenDay: w(10) }, now: NOW }).reason, /^5h window at 40% \(rejected\)/);
  assert.equal(usageGate({ ...cfg, enabled: false }, { usage: { fiveHour: w(100), sevenDay: w(100) }, now: NOW }), null);
});

test('usage override (TUI U): skips the thresholds until it expires, never a rejected window', async () => {
  const { usageGate, setUsageOverride, readUsageOverride, clearUsageOverride } = await import('../dist/lib/usage.js');
  const cfg = { enabled: true, fiveHour: 90, sevenDay: 95 };
  const w = (pct, status = 'allowed') => ({ pct, resetsAt: NOW / 1000 + 3600, status });
  const over = { fiveHour: w(93), sevenDay: w(10) };
  assert.ok(usageGate(cfg, { usage: over, now: NOW }), 'held without the override');
  setUsageOverride(NOW + 3_600_000, NOW);
  assert.equal(readUsageOverride(NOW).until, NOW + 3_600_000);
  assert.equal(usageGate(cfg, { usage: over, now: NOW }), null, 'forced: goes');
  assert.match(usageGate(cfg, { usage: { fiveHour: w(93, 'rejected'), sevenDay: w(10) }, now: NOW }).reason, /rejected/, 'Claude refusing still holds');
  assert.equal(readUsageOverride(NOW + 3_600_001), null, 'expired at the reset');
  assert.ok(usageGate(cfg, { usage: over, now: NOW + 3_600_001 }), 'held again after it');
  assert.equal(clearUsageOverride(), true);
  assert.equal(readUsageOverride(NOW), null);
});
