// One session per issue: launchStage refuses while the issue's session still runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-session-guard-'));
process.env.ISSUE_MINER_STATE_DIR = state;
const { liveSession } = await import('../lib/active.js');
const { launchStage } = await import('../lib/stages.js');
const { upsertLifecycle } = await import('../lib/lifecycle.js');

const writeActive = (pid) => {
  mkdirSync(join(state, 'active'), { recursive: true });
  writeFileSync(join(state, 'active', 'ENG-9.json'), JSON.stringify({ identifier: 'ENG-9', pid, stage: 'reviewing' }));
};

test('liveSession: the active entry while its process runs, null once it is gone', () => {
  writeActive(process.pid);
  assert.equal(liveSession('ENG-9').pid, process.pid);
  writeActive(2 ** 22 + 12345); // no such pid
  assert.equal(liveSession('ENG-9'), null);
  assert.equal(liveSession('ENG-404'), null);
});

test('launchStage refuses a second session while one runs for the issue', () => {
  upsertLifecycle('ENG-9', { state: 'coding', title: 'x' });
  writeActive(process.pid);
  assert.throws(() => launchStage('ENG-9', {}), /ENG-9 already has a reviewing session running \(pid \d+\)/);
});

test('re-reviews use stageModels["re-reviewing"], falling back to "reviewing"', async () => {
  const { agentForStage, stageVariant } = await import('../lib/stages.js');
  const cfg = { agent: { name: 'claude', bin: 'claude', args: [] }, agents: {}, stageModels: { reviewing: 'opus', 're-reviewing': 'sonnet' } };
  assert.deepEqual(agentForStage(cfg, 're-reviewing').args, ['--model', 'sonnet']);
  assert.deepEqual(agentForStage(cfg, 'reviewing').args, ['--model', 'opus']);
  assert.deepEqual(agentForStage({ ...cfg, stageModels: { reviewing: 'opus' } }, 're-reviewing').args, ['--model', 'opus']);
  const findings = [{ severity: 'blocking', problem: 'x' }];
  assert.equal(stageVariant({ state: 'reviewing', fixRound: 1, lastReview: { head: 'abc', findings } }), 're-reviewing');
  assert.equal(stageVariant({ state: 'reviewing', fixRound: 0, lastReview: { head: 'abc', findings } }), 'reviewing');
  assert.equal(stageVariant({ state: 'reviewing', fixRound: 1, lastReview: null }), 'reviewing', 'no findings recorded: full review');
});
