// A release whose tracking failed to start (GitHub timed out) is retried by watch; Mark
// released closes the stage it was following.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'im-relstart-'));
const state = join(home, 'state');
const bin = join(home, 'bin');
mkdirSync(state, { recursive: true }); mkdirSync(bin);
// gh: the first `pr view` times out, the next ones answer.
writeFileSync(join(bin, 'gh'), `#!/bin/sh
n=$(cat "${home}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${home}/n"
if [ "$1 $2" = "pr view" ]; then
  if [ $n -eq 1 ]; then echo 'Post "https://api.github.com/graphql": dial tcp: connect: operation timed out' >&2; exit 1; fi
  echo '{"mergeCommit":{"oid":"m3rg3"},"mergedAt":"2026-12-15T10:00:00Z","baseRefName":"main","state":"MERGED"}'; exit 0
fi
exit 1
`);
chmodSync(join(bin, 'gh'), 0o755);
writeFileSync(join(home, 'config.json'), JSON.stringify({
  workspaceRoot: home, teamKey: 'ENG', labelMap: {}, maxConcurrent: 0, usageGate: { enabled: false }, linearSync: { enabled: false },
  release: { enabled: true, checksAt: [0, 30], stages: [{ name: 'staging', trigger: 'merge', deployJob: 'deploy-staging' }, { name: 'production', trigger: 'release', deployJob: 'deploy-production' }] },
}));
writeFileSync(join(state, 'lifecycle.json'), JSON.stringify({ 'ENG-1': { state: 'merged', title: 'a', prUrl: 'https://github.com/o/r/pull/1' } }));
Object.assign(process.env, { ISSUE_MINER_HOME: home, ISSUE_MINER_CONFIG: join(home, 'config.json'), ISSUE_MINER_STATE_DIR: state, LINEAR_API_KEY: 'lin_test', ISSUE_MINER_NO_NOTIFY: '1', PATH: `${bin}:${process.env.PATH}` });
const { startRelease, retryReleaseStarts, RELEASE_POLL_MS, RELEASE_START_TRIES } = await import('../dist/lib/cli/release-flow.js');
const { getLifecycle, upsertLifecycle } = await import('../dist/lib/lifecycle.js');
const { loadConfig } = await import('../dist/lib/config.js');
const { closedByHand } = await import('../dist/lib/commands/issue.js');

test('release tracking that failed to start is tried again (not before RELEASE_POLL_MS, at most RELEASE_START_TRIES times)', async () => {
  const cfg = loadConfig();
  assert.equal(await startRelease('ENG-1', cfg), false);
  const f = getLifecycle('ENG-1').releaseStart;
  assert.equal(f.tries, 1);
  assert.match(f.error, /timed out/);
  assert.deepEqual(await retryReleaseStarts(cfg, { now: Date.parse(f.failedAt) + 1000 }), [], 'too soon');
  assert.deepEqual(await retryReleaseStarts(cfg, { now: Date.parse(f.failedAt) + RELEASE_POLL_MS + 1 }), ['ENG-1']);
  const lc = getLifecycle('ENG-1');
  assert.deepEqual([lc.state, lc.release.stage, lc.release.mergeSha, lc.releaseStart], ['release-waiting', 'staging', 'm3rg3', null]);
  upsertLifecycle('ENG-1', { state: 'merged', release: null, releaseStart: { failedAt: new Date(0).toISOString(), tries: RELEASE_START_TRIES, error: 'x' } });
  assert.deepEqual(await retryReleaseStarts(cfg), [], 'gave up');
});

test('closedByHand: a stage left mid-way goes into the history (checks skipped); a finished record is left as it is', () => {
  const open = { repo: 'o/r', stage: 'staging', phase: 'monitor', deploy: { sha: 'm', finishedAt: '2026-12-15T10:27:00Z' }, checks: [{ verdict: 'ok' }], history: [] };
  const closed = closedByHand(open);
  assert.equal(closed.phase, null);
  assert.deepEqual(closed.history, [{ stage: 'staging', deploy: open.deploy, checks: [{ verdict: 'ok' }], checksSkipped: true, byHand: true }]);
  const done = { stage: 'production', phase: null, history: [{ stage: 'production', checks: [] }] };
  assert.equal(closedByHand(done), done);
  assert.equal(closedByHand(undefined), undefined);
});
