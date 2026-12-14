// `issue-miner release-check <ID>`: a release check asked by hand, whatever the schedule says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'issue-miner.js');
const ago = (m) => new Date(Date.now() - m * 60_000).toISOString();

function sandbox(lifecycle) {
  const home = mkdtempSync(join(tmpdir(), 'im-relcheck-'));
  const state = join(home, 'state');
  mkdirSync(state);
  // No slot (and the release stage takes one): every check is held, nothing launches.
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    workspaceRoot: home, teamKey: 'ENG', labelMap: {}, maxConcurrent: 0, usageGate: { enabled: false }, linearSync: { enabled: false },
    release: { enabled: true, usesSlot: true, checksAt: [0, 30], stages: [{ name: 'staging', trigger: 'merge', deployJob: 'deploy-staging' }, { name: 'production', trigger: 'release', deployJob: 'deploy-production' }] },
  }));
  writeFileSync(join(state, 'lifecycle.json'), JSON.stringify(lifecycle));
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ISSUE_MINER_HOME: home, ISSUE_MINER_CONFIG: join(home, 'config.json'), ISSUE_MINER_STATE_DIR: state, ISSUE_MINER_NO_NOTIFY: '1', LINEAR_API_KEY: 'lin_test' },
  });
  return { run, lc: () => JSON.parse(readFileSync(join(state, 'lifecycle.json'), 'utf8')) };
}

test('release-check: re-checks the last stage of a released issue whose checks were skipped; checks a fresh deploy now; refuses the rest', () => {
  const deployed = { status: 'success', sha: 'abc1234', finishedAt: ago(180) };
  const sb = sandbox({
    'ENG-1': { state: 'released', title: 'a', prUrl: 'https://github.com/o/r/pull/1', release: { repo: 'o/r', stage: 'production', phase: null, history: [
      { stage: 'staging', deploy: { ...deployed, finishedAt: ago(240) }, checks: [{}, {}] },
      { stage: 'production', tag: 'v1.0.0', deploy: deployed, checks: [], checksSkipped: true },
    ] } },
    'ENG-2': { state: 'release-waiting', title: 'b', prUrl: 'https://github.com/o/r/pull/2', release: { repo: 'o/r', stage: 'staging', phase: 'monitor', deploy: { ...deployed, finishedAt: ago(5) }, checks: [], nextCheckAt: new Date(Date.now() + 25 * 60_000).toISOString(), history: [] } },
    'ENG-3': { state: 'pr-open', title: 'c', prUrl: 'https://github.com/o/r/pull/3' },
  });
  const r = sb.run('release-check', 'ENG-1', 'ENG-2', 'ENG-3');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lc = sb.lc();
  assert.equal(lc['ENG-1'].state, 'release-monitoring');
  assert.deepEqual([lc['ENG-1'].release.stage, lc['ENG-1'].release.tag, lc['ENG-1'].release.deploy.sha, lc['ENG-1'].release.checks.length, lc['ENG-1'].release.manualCheck], ['production', 'v1.0.0', 'abc1234', 0, true]);
  assert.deepEqual(lc['ENG-1'].release.history.map((h) => h.stage), ['staging'], 'the re-checked stage leaves the history until its check is in');
  assert.equal(lc['ENG-2'].state, 'release-monitoring', 'a deploy not due for its check yet is checked now');
  assert.equal(lc['ENG-2'].release.manualCheck, true);
  assert.equal(lc['ENG-3'].state, 'pr-open');
  assert.match(r.stdout, /ENG-1: production check queued/);
  assert.match(r.stdout, /ENG-3 is pr-open: no release to check/);
  // Past the checks window, a held check asked by hand is not skipped by the next follow-up.
  assert.equal(sb.run('release-poll', 'ENG-1').status, 0);
  assert.equal(sb.lc()['ENG-1'].state, 'release-monitoring');
});
