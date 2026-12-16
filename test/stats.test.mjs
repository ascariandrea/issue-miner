import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStats, formatStats } from '../dist/lib/stats.js';

const lifecycle = {
  'ENG-1': { repoTop: '/w/api', history: [
    { state: 'coding', at: '2026-01-01T10:00:00Z' },
    { state: 'reviewing', at: '2026-01-01T10:10:00Z' },
    { state: 'fixing', at: '2026-01-01T10:12:00Z' },
    { state: 'reviewing', at: '2026-01-01T10:14:00Z' },
    { state: 'pr-open', at: '2026-01-01T10:15:00Z' },
  ] },
  'ENG-2': { repoTop: '/w/web', history: [{ state: 'coding', at: '2026-01-02T10:00:00Z' }, { state: 'pr-open', at: '2026-01-02T10:30:00Z' }] },
};
const launch = (id, stage, logPath, at, variant) => ({ type: 'launch', id, stage, variant, logPath, at });
const events = [
  launch('ENG-1', 'coding', 'a', '2026-01-01T10:00:00Z'),
  launch('ENG-1', 'reviewing', 'b', '2026-01-01T10:10:00Z'),
  launch('ENG-1', 'fixing', 'c', '2026-01-01T10:12:00Z'),
  launch('ENG-1', 'reviewing', 'd', '2026-01-01T10:14:00Z', 're-reviewing'),
  launch('ENG-1', 'reviewing', 'd', '2026-01-01T10:14:00Z', 're-reviewing'), // same log twice
  launch('ENG-1', 'qa-provisioning', 'e', '2026-01-01T10:16:00Z'),
  launch('ENG-2', 'coding', 'f', '2026-01-02T10:00:00Z'),
  { type: 'info', id: 'ENG-2', at: '2026-01-02T10:01:00Z' },
];
const costs = { a: 1.5, b: 2, c: 0.5, d: 0.4, f: 1 };

test('stats: cost per stage, variants apart, deduped logs, reviews per coded issue', () => {
  const s = computeStats({ events, lifecycle, costOf: (e) => costs[e.logPath] ?? null });
  const by = Object.fromEntries(s.stages.map((r) => [r.stage, r]));
  assert.equal(by.coding.sessions, 2);
  assert.equal(by.coding.cost, 2.5);
  assert.equal(by.reviewing.sessions, 1);
  assert.equal(by['re-reviewing'].sessions, 1);
  assert.equal(by['qa-provisioning'], undefined); // env creation: timed from history, not a session
  assert.equal(s.sessions, 5);
  assert.equal(s.reviewsPerIssue, 1); // 2 reviews / 2 coded issues
  assert.equal(by.coding.medianMin, 30);
  assert.equal(by.reviewing.n, 2);
  assert.equal(s.stages[0].stage, 'coding'); // most expensive first
  assert.match(formatStats(s), /reviews per coded issue: 1\.00 \(2 issues\)/);
});

test('stats: --repo and --since narrow sessions and time', () => {
  const s = computeStats({ events, lifecycle, repo: 'api', since: '2026-01-01T10:11:00Z', costOf: (e) => costs[e.logPath] ?? null });
  const by = Object.fromEntries(s.stages.map((r) => [r.stage, r]));
  assert.equal(by.coding, undefined);
  assert.equal(s.sessions, 2); // fixing + re-review
  assert.equal(s.reviewsPerIssue, null); // no coding session in the window
  assert.equal(by.reviewing.n, 2); // transitions ending after `since`
});

test('stats: a session without a cost counts as pending', () => {
  const s = computeStats({ events: [launch('ENG-2', 'coding', 'x', '2026-01-02T10:00:00Z')], lifecycle });
  assert.equal(s.pending, 1);
  assert.equal(s.stages[0].avgCost, null);
});
