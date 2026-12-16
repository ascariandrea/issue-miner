// While on-exit finishes a stage (gate checks, transition), no launch starts that stage again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'im-finishing-'));
const state = join(home, 'state');
mkdirSync(join(state, 'active'), { recursive: true });
process.env.ISSUE_MINER_HOME = home;
process.env.ISSUE_MINER_STATE_DIR = state;
const { markExiting, clearExiting, finishingElsewhere } = await import('../dist/lib/active.js');
const { launchIfSlot } = await import('../dist/lib/cli/flow.js');
const marker = (id) => join(state, 'active', `${id}.exiting`);

test('another process finishing the stage holds launches; our own marker (on-exit launching the next stage) does not; a dead one is dropped', async () => {
  const other = spawn('sleep', ['30']);
  try {
    writeFileSync(marker('ENG-1'), JSON.stringify({ pid: other.pid, at: new Date().toISOString() }));
    assert.equal(finishingElsewhere('ENG-1'), other.pid);
    const cfg = { maxConcurrent: 5, usageGate: { enabled: false } };
    const said = []; const log = console.log; console.log = (m) => said.push(String(m));
    try { assert.equal(launchIfSlot('ENG-1', cfg, 'watch'), false, 'the stage that is ending is not launched again'); } finally { console.log = log; }
    assert.match(said.join('\n'), /still finishing \(on-exit, pid \d+\)/);
    clearExiting('ENG-1');
    assert.equal(existsSync(marker('ENG-1')), true, "another process's marker is not ours to clear");

    markExiting('ENG-2');
    assert.equal(finishingElsewhere('ENG-2'), null, 'on-exit itself may launch the next stage');
    clearExiting('ENG-2');
    assert.equal(existsSync(marker('ENG-2')), false);
  } finally { other.kill(); }
  await new Promise((r) => other.once('exit', r));
  assert.equal(finishingElsewhere('ENG-1'), null);
  assert.equal(existsSync(marker('ENG-1')), false, 'a dead finisher leaves nothing behind');
});
