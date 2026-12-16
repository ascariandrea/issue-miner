// Errors in one place (issue-miner errors): kinds, both sources, acks, the CLI and the town.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'im-errors-'));
const state = join(home, 'state');
process.env.ISSUE_MINER_HOME = home;
process.env.ISSUE_MINER_STATE_DIR = state;
mkdirSync(state, { recursive: true });
const { errorSig, recordError, collectErrors, groupErrors, ackErrors, readAcks, ERRORS_PATH } = await import('../dist/lib/errors.js');
const { EVENTS_PATH } = await import('../dist/lib/events.js');
const { startTownServer } = await import('../dist/lib/town.js');
const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'issue-miner.js');
const line = (e) => `${JSON.stringify(e)}\n`;

test('errorSig: ids, numbers, links, paths and commands taken out, so one kind groups its occurrences', () => {
  assert.equal(errorSig('the coding session exited with code 1. `issue-miner logs ENG-12` shows where it failed — more'), 'the coding session exited with code N. <cmd> shows where it failed');
  assert.equal(errorSig('qa of acme/demo#84 FAILED: env at /Users/me/x not ready after 45 min'), errorSig('qa of acme/web#9 FAILED: env at /home/ci/y not ready after 30 min'));
  assert.equal(errorSig('could not mark https://github.com/o/r/pull/3 ready'), 'could not mark <url> ready');
});

test('collect + group: own errors and error events, stage crashes from attention lines; an ack hides a kind until it happens again', () => {
  writeFileSync(EVENTS_PATH, [
    line({ at: '2026-12-01T10:00:00Z', id: 'ENG-1', type: 'error', msg: 'Linear sync failed: Fetch failed' }),
    line({ at: '2026-12-01T11:00:00Z', id: 'ENG-2', type: 'error', msg: 'Linear sync failed: Fetch failed' }),
    line({ at: '2026-12-01T12:00:00Z', id: 'ENG-3', type: 'attention', msg: 'the coding stage stopped (exit 1): no fetch' }),
    line({ at: '2026-12-01T12:30:00Z', id: 'ENG-3', type: 'attention', msg: 'E2E QA could not test the change' }),
    line({ at: '2026-12-01T13:00:00Z', id: 'ENG-4', type: 'info', msg: 'all good' }),
  ].join(''));
  writeFileSync(ERRORS_PATH, line({ at: '2026-12-01T14:00:00Z', source: 'cli', cmd: 'start ENG-5', msg: 'boom', stack: 'Error: boom\n    at x (a.js:1:1)' }));
  const all = collectErrors({ since: '2026-12-01T00:00:00Z' });
  assert.deepEqual(all.map((e) => e.source), ['event', 'event', 'stage', 'cli'], 'a plain attention line is not an error');
  let groups = groupErrors(all);
  assert.deepEqual(groups.map((g) => [g.sig, g.count]), [['boom', 1], ['the coding stage stopped (exit N): no fetch', 1], ['Linear sync failed: Fetch failed', 2]]);
  assert.deepEqual(groups[2].ids, ['ENG-1', 'ENG-2']);
  assert.match(groups[0].stack, /at x/);

  const acks = ackErrors(['Linear sync failed: Fetch failed'], undefined, '2026-12-01T15:00:00Z');
  assert.deepEqual(groupErrors(all, { acks }).map((g) => g.sig), ['boom', 'the coding stage stopped (exit N): no fetch']);
  assert.equal(groupErrors(all, { acks, all: true }).length, 3, '--all shows acknowledged kinds too');
  const again = [...all, { at: '2026-12-01T16:00:00Z', source: 'event', msg: 'Linear sync failed: Fetch failed', id: 'ENG-6' }];
  const back = groupErrors(again, { acks }).find((g) => g.sig === 'Linear sync failed: Fetch failed');
  assert.deepEqual([back.count, back.ids], [1, ['ENG-6']], 'back after its ack: only the new occurrence counts');
  assert.ok(readAcks()['Linear sync failed: Fetch failed']);
});

test('a CLI command that throws is recorded with its command line and stack', () => {
  writeFileSync(ERRORS_PATH, '');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ workspaceRoot: home, teamKey: 'ENG', labelMap: {} }));
  const r = spawnSync(process.execPath, [bin, 'release-check'], { encoding: 'utf8', env: { ...process.env, ISSUE_MINER_CONFIG: join(home, 'config.json'), LINEAR_API_KEY: 'lin_test', ISSUE_MINER_NO_NOTIFY: '1' } });
  assert.equal(r.status, 1);
  const [e] = readFileSync(ERRORS_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(e.source, 'cli');
  assert.equal(e.cmd, 'release-check');
  assert.match(e.msg, /release tracking is off/);
  assert.match(e.stack, /issue-miner|release/);
});

test('town: the page reports its errors (our origin only); a failed action is recorded; /api/errors groups them', async () => {
  writeFileSync(ERRORS_PATH, '');
  writeFileSync(EVENTS_PATH, '');
  const run = async () => ({ code: 1, out: 'reconcile: something broke\nfatal: gh said no' });
  const server = await startTownServer({ port: 0, path: EVENTS_PATH, lifecycle: { 'ENG-9': { state: 'pr-open' } }, run });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const report = (headers) => fetch(`${base}/api/client-error`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ msg: 'town page: x is undefined (app.js:12)', stack: 'TypeError: x' }) });
    assert.equal((await report({ origin: 'https://evil.test' })).status, 403);
    assert.equal((await report({ origin: base })).status, 200);
    const token = (await (await fetch(`${base}/`)).text()).match(/name="town-token" content="([0-9a-f]+)"/)[1];
    const r = await fetch(`${base}/api/action`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'x-town-token': token }, body: JSON.stringify({ id: 'ENG-9', action: 'sync' }) });
    assert.equal(r.status, 500);
    const recorded = readFileSync(ERRORS_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(recorded.map((e) => [e.source, e.id ?? null, e.msg]), [['town', null, 'town page: x is undefined (app.js:12)'], ['town-action', 'ENG-9', 'sync failed: fatal: gh said no']]);
    const { groups } = await (await fetch(`${base}/api/errors`)).json();
    assert.deepEqual(groups.map((g) => g.sources[0]), ['town-action', 'town']);
  } finally { server.close(); }
});

test('recordError never throws (a reporting failure must not break what failed)', () => {
  assert.doesNotThrow(() => recordError({ source: 'cli', msg: 'x'.repeat(5000) }));
  assert.ok(existsSync(ERRORS_PATH));
});
