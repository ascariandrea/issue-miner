// `start` without a terminal (Issue Miner Town, scripts) cannot ask "launch anyway?" over the
// concurrency limit: a tracked issue in an agent stage waits for a slot instead of crashing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'issue-miner.js');

function sandbox(lifecycle) {
  const home = mkdtempSync(join(tmpdir(), 'im-start-'));
  const state = join(home, 'state');
  mkdirSync(state);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ workspaceRoot: home, teamKey: 'ENG', labelMap: {}, maxConcurrent: 0 }));
  writeFileSync(join(state, 'lifecycle.json'), JSON.stringify(lifecycle));
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ISSUE_MINER_HOME: home, ISSUE_MINER_CONFIG: join(home, 'config.json'), ISSUE_MINER_STATE_DIR: state, ISSUE_MINER_NO_NOTIFY: '1', LINEAR_API_KEY: 'lin_test' },
  });
  return { run, lc: () => JSON.parse(readFileSync(join(state, 'lifecycle.json'), 'utf8')) };
}

test('start, no terminal, every slot busy: a tracked agent stage waits for a slot', () => {
  const sb = sandbox({ 'ENG-1': { state: 'coding', title: 'x' } });
  const r = sb.run('start', 'ENG-1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0\/0 sessions busy: ENG-1 waits for a slot/);
  assert.equal(sb.lc()['ENG-1'].awaitingSlot, true);
});

test('start, no terminal: a state with no agent stage is refused with a clear message', () => {
  const sb = sandbox({ 'ENG-2': { state: 'pr-open', title: 'x' } });
  const r = sb.run('start', 'ENG-2');
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /ENG-2 is in state "pr-open", which has no agent stage to start/);
  assert.equal(sb.lc()['ENG-2'].awaitingSlot, undefined);
});
