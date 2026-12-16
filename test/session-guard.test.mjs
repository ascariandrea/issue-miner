// One session per issue: launchStage refuses while the issue's session still runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-session-guard-'));
process.env.ISSUE_MINER_STATE_DIR = state;
const { liveSession } = await import('../dist/lib/active.js');
const { launchStage } = await import('../dist/lib/stages.js');
const { upsertLifecycle } = await import('../dist/lib/lifecycle.js');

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
  const { agentForStage, stageVariant } = await import('../dist/lib/stages.js');
  const cfg = { agent: { name: 'claude', bin: 'claude', args: [] }, agents: {}, stageModels: { reviewing: 'opus', 're-reviewing': 'sonnet' } };
  assert.deepEqual(agentForStage(cfg, 're-reviewing').args, ['--model', 'sonnet']);
  assert.deepEqual(agentForStage(cfg, 'reviewing').args, ['--model', 'opus']);
  assert.deepEqual(agentForStage({ ...cfg, stageModels: { reviewing: 'opus' } }, 're-reviewing').args, ['--model', 'opus']);
  const findings = [{ severity: 'blocking', problem: 'x' }];
  assert.equal(stageVariant({ state: 'reviewing', fixRound: 1, lastReview: { head: 'abc', findings } }), 're-reviewing');
  assert.equal(stageVariant({ state: 'reviewing', fixRound: 0, lastReview: { head: 'abc', findings } }), 'reviewing');
  assert.equal(stageVariant({ state: 'reviewing', fixRound: 1, lastReview: null }), 'reviewing', 'no findings recorded: full review');
});

test('liveSession: a live paperclip-stage waiter counts even without an active entry', async () => {
  const { spawn } = await import('node:child_process');
  assert.equal(liveSession('ENG-77'), null);
  mkdirSync(join(state, 'paperclip'), { recursive: true });
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'paperclip-stage', 'ENG-77', '--run', 'r0'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(liveSession('ENG-77'), null, 'a waiter of another home (no launch file here) does not count');
  other.kill();
  writeFileSync(join(state, 'paperclip', 'ENG-77-r1.launch.json'), '{}');
  const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'paperclip-stage', 'ENG-77', '--run', 'r1'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(liveSession('ENG-77')?.pid, p.pid);
    assert.equal(liveSession('ENG-7'), null, 'ENG-7 is not ENG-77');
  } finally { p.kill(); }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(liveSession('ENG-77'), null);
});

test('liveSession: the stage own wrapper (an ancestor, e.g. on-exit launching the next stage) is not a live waiter', () => {
  const r = spawnSync('bash', ['-c', `"${process.execPath}" --input-type=module -e 'process.env.ISSUE_MINER_STATE_DIR=${JSON.stringify(state)};const {liveSession}=await import(${JSON.stringify(new URL('../dist/lib/active.js', import.meta.url).href)});console.log(JSON.stringify(liveSession("ENG-78")))'; : paperclip-stage ENG-78 --run r1`], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'null', r.stderr);
});
