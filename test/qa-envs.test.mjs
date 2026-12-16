// QA env cap: reclaim the env of an issue whose QA finished, never one in use or a job's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'issue-miner-qa-envs-'));
const deleted = [];
globalThis.__qaEnvDeletes = deleted;
writeFileSync(join(root, 'adapter.mjs'), `export default () => ({
  name: 'fake-envs', supportsEnvs: true,
  planRun: () => ({ kind: 'skip', reason: 'x' }), launchRun: () => ({}),
  envExists: (env) => env.ns !== 'qa-gone',
  deleteEnv: (env) => { globalThis.__qaEnvDeletes.push(env.ns); return { ok: true, out: '' }; },
  envDeleteHint: (env) => 'delete ' + env.name,
});`);
writeFileSync(join(root, 'config.json'), JSON.stringify({ qa: { enabled: true, adapter: './adapter.mjs' } }));
process.env.ISSUE_MINER_CONFIG = join(root, 'config.json');
process.env.ISSUE_MINER_STATE_DIR = join(root, 'state');
mkdirSync(join(root, 'state'), { recursive: true });

const { upsertLifecycle, getLifecycle } = await import('../dist/lib/lifecycle.js');
const { liveCreatedEnvs, reclaimIdleEnv, deleteFailedEnv } = await import('../dist/lib/qa-envs.js');
const env = (n, extra = {}) => ({ name: n, ns: `qa-${n}`, created: true, ...extra });
const cfg = { qa: { maxEnvs: 3, reclaimIdleEnvs: true } };

test('at the cap the idle env QA finished with longest ago goes; busy issues and gone envs are left', () => {
  upsertLifecycle('ENG-1', { state: 'pr-open', qa: { verdict: 'PARTIAL', finishedAt: '2026-01-01T09:00:00Z' }, qaEnv: env('eng-1') });
  upsertLifecycle('ENG-2', { state: 'pr-open', qa: { verdict: 'PASS', finishedAt: '2026-01-01T08:00:00Z' }, qaEnv: env('eng-2') });
  upsertLifecycle('ENG-3', { state: 'qa-running', qa: { verdict: 'RUNNING' }, qaEnv: env('eng-3') });
  upsertLifecycle('ENG-4', { state: 'pr-open', qaEnv: { name: 'gone', ns: 'qa-gone', created: true } });
  upsertLifecycle('ENG-5', { state: 'merged', qaEnv: env('eng-5') });

  const live = liveCreatedEnvs('ENG-9');
  assert.deepEqual(live.map((e) => e.env.ns), ['qa-eng-1', 'qa-eng-2', 'qa-eng-3']);
  assert.equal(getLifecycle('ENG-4').qaEnv.created, false, 'a gone env frees its slot');

  const after = reclaimIdleEnv(live, 'ENG-9', cfg);
  assert.deepEqual(deleted, ['qa-eng-2'], 'the one whose QA finished first');
  assert.deepEqual(after.map((e) => e.env.ns), ['qa-eng-1', 'qa-eng-3']);
  assert.equal(getLifecycle('ENG-2').qaEnv.created, false);
  assert.equal(getLifecycle('ENG-2').qaEnv.reclaimedFor, 'ENG-9');

  // Under the cap, or with reclaiming off: nothing deleted.
  assert.equal(reclaimIdleEnv(after, 'ENG-9', cfg).length, 2);
  assert.equal(reclaimIdleEnv(live, 'ENG-9', { qa: { maxEnvs: 3, reclaimIdleEnvs: false } }).length, 3);
  assert.deepEqual(deleted, ['qa-eng-2']);
});

test('only idle envs are reclaimed: with every env busy, the cap holds', () => {
  deleted.length = 0;
  upsertLifecycle('ENG-1', { state: 'qa-fixing' });
  const live = liveCreatedEnvs('ENG-9');
  assert.equal(reclaimIdleEnv(live, 'ENG-9', { qa: { maxEnvs: 2, reclaimIdleEnvs: true } }).length, 2);
  assert.deepEqual(deleted, []);
});

test('a failed creation deletes its half-built env; a failed redeploy or a reused env does not', () => {
  deleted.length = 0;
  upsertLifecycle('ENG-7', { state: 'pr-open', qaEnv: env('eng-7') });
  deleteFailedEnv('ENG-7', getLifecycle('ENG-7').qaEnv);
  assert.deepEqual(deleted, ['qa-eng-7']);
  assert.equal(getLifecycle('ENG-7').qaEnv.created, false);
  deleteFailedEnv('ENG-8', env('eng-8', { redeploying: true }));
  deleteFailedEnv('ENG-8', env('eng-8', { created: false }));
  assert.deepEqual(deleted, ['qa-eng-7']);
});

test('an env still being created is not "gone" even before its namespace exists', () => {
  // qa-gone does not exist yet: the issue is creating it (the env tool makes the namespace later).
  upsertLifecycle('ENG-6', { state: 'qa-provisioning', qa: { verdict: 'PROVISIONING' }, qaEnv: { name: 'gone', ns: 'qa-gone', created: true } });
  const live = liveCreatedEnvs('ENG-9');
  assert.equal(getLifecycle('ENG-6').qaEnv.created, true, 'still ours');
  assert.equal(getLifecycle('ENG-6').qaEnv.goneAt, undefined);
  assert.ok(live.some((e) => e.owner === 'ENG-6'), 'it counts against the cap');
});

test('cleanup deletes an env once marked gone by mistake that still exists', async () => {
  const { cleanupIssue } = await import('../dist/lib/cleanup.js');
  deleted.length = 0;
  const lc = { state: 'merged', qaEnv: { name: 'eng-7', ns: 'qa-eng-7', created: false, goneAt: '2026-01-01T00:00:00Z' } };
  const res = cleanupIssue('ENG-7', lc, {});
  assert.deepEqual(deleted, ['qa-eng-7']);
  assert.match(res.actions.join(), /QA env qa-eng-7 deleted/);
  const gone = cleanupIssue('ENG-8', { state: 'merged', qaEnv: { name: 'gone', ns: 'qa-gone', created: false, goneAt: '2026-01-01T00:00:00Z' } }, {});
  assert.deepEqual(gone.actions, [], 'really gone: nothing to delete');
});
