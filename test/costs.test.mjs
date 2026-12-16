// What an issue cost: its sessions' total_cost_usd, QA runs and report sessions included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-costs-'));
const runs = mkdtempSync(join(tmpdir(), 'issue-miner-costs-runs-'));
process.env.ISSUE_MINER_STATE_DIR = state;
process.env.ISSUE_MINER_QA_RUNS_DIR = runs;
const { issueCost, costByStage, formatCost, logCost } = await import('../dist/lib/costs.js');

mkdirSync(join(state, 'logs'), { recursive: true });
mkdirSync(join(state, 'qa'), { recursive: true });
const session = (name, cost) => {
  const p = join(state, 'logs', name);
  writeFileSync(p, `{"type":"assistant"}\n${cost == null ? '' : `{"type":"result","total_cost_usd":${cost},"usage":{}}\n[on-exit] advanced\n`}`);
  return p;
};
const launch = (id, stage, logPath, at) => appendFileSync(join(state, 'events.jsonl'), `${JSON.stringify({ at, id, type: 'launch', stage, logPath, msg: 'x' })}\n`);

test('sums finished sessions per issue and stage; QA runs through their agent log; running ones are pending', () => {
  launch('ENG-1', 'coding', session('ENG-1-a.log', 1.25), '2026-01-01T10:00:00Z');
  launch('ENG-1', 'reviewing', session('ENG-1-b.log', 2.5), '2026-01-01T10:10:00Z');
  launch('ENG-1', 'reviewing', session('ENG-1-c.log', 0.75), '2026-01-01T10:20:00Z');
  const qaLog = join(state, 'qa', 'ENG-1-run.log');
  writeFileSync(qaLog, 'QA run r42 started (env qa)\nexit=0  verdict=PASS  artifacts=/x\n');
  mkdirSync(join(runs, 'r42'), { recursive: true });
  writeFileSync(join(runs, 'r42', 'events.jsonl'), '{"type":"result","total_cost_usd":3.1}\n');
  launch('ENG-1', 'qa-running', qaLog, '2026-01-01T10:30:00Z');
  launch('ENG-1', 'qa-provisioning', join(state, 'qa', 'ENG-1-provision.log'), '2026-01-01T10:25:00Z');
  launch('ENG-1-qa-report', 'qa-reporting', session('ENG-1-qa-report-a.log', 0.4), '2026-01-01T10:40:00Z');
  launch('ENG-1', 'qa-fixing', session('ENG-1-d.log', null), '2026-01-01T10:50:00Z');
  launch('ENG-2', 'coding', session('ENG-2-a.log', 9), '2026-01-01T11:00:00Z');

  const c = issueCost('ENG-1');
  assert.equal(c.sessions.length, 6, 'env creation is not a session');
  assert.equal(c.known, 5);
  assert.equal(c.pending, 1);
  assert.equal(Math.round(c.total * 100), 800);
  assert.equal(formatCost(c), '$8.00+');
  assert.deepEqual(costByStage(c).map((s) => [s.stage, Math.round(s.cost * 100), s.sessions, s.pending]), [
    ['coding', 125, 1, 0], ['reviewing', 325, 2, 0], ['qa-running', 310, 1, 0], ['qa-reporting', 40, 1, 0], ['qa-fixing', 0, 1, 1],
  ]);
  assert.equal(formatCost(issueCost('ENG-2')), '$9.00');
  assert.equal(formatCost(issueCost('ENG-404')), '');
});

test('a session that ends later gets its cost; nothing started yet reads $…', () => {
  appendFileSync(join(state, 'logs', 'ENG-1-d.log'), '{"type":"result","total_cost_usd":1.5}\n');
  assert.equal(formatCost(issueCost('ENG-1')), '$9.50');
  launch('ENG-3', 'coding', session('ENG-3-a.log', null), '2026-01-01T12:00:00Z');
  assert.equal(formatCost(issueCost('ENG-3')), '$…');
  assert.equal(logCost(join(state, 'logs', 'missing.log')), null);
});
