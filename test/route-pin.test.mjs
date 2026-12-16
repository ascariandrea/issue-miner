// Routing by hand: `issue-miner route <ID> <dir>` pins an issue to a project; a later refresh
// from Linear (start, triage) no longer re-routes it by label until `route <ID> --unpin`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rerouteFor } from '../dist/lib/cli/flow.js';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'issue-miner.js');

function sandbox(lifecycle) {
  const home = mkdtempSync(join(tmpdir(), 'im-route-'));
  const state = join(home, 'state');
  mkdirSync(state);
  for (const d of ['alpha', 'beta']) mkdirSync(join(home, d));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ workspaceRoot: home, teamKey: 'ENG', labelMap: { Alpha: 'alpha', Beta: 'beta' }, maxConcurrent: 0, usageGate: { enabled: false } }));
  writeFileSync(join(state, 'lifecycle.json'), JSON.stringify(lifecycle));
  const runIn = (cwd, ...args) => spawnSync(process.execPath, [bin, ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ISSUE_MINER_HOME: home, ISSUE_MINER_CONFIG: join(home, 'config.json'), ISSUE_MINER_STATE_DIR: state, ISSUE_MINER_NO_NOTIFY: '1', LINEAR_API_KEY: 'lin_test' },
  });
  const run = (...args) => runIn(undefined, ...args);
  const lc = () => JSON.parse(readFileSync(join(state, 'lifecycle.json'), 'utf8'));
  const events = () => readFileSync(join(state, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { run, runIn, lc, events, home };
}

test('route <ID> <dir>: moves a tracked issue to another project, drops its workdir, pins it; --unpin undoes the pin', () => {
  const sb = sandbox({ 'ENG-1': { state: 'triaging', title: 'x', projectRel: 'alpha', projectAbs: '/x/alpha', workdirRel: 'alpha', branch: 'feature/eng-1' } });
  const r = sb.run('route', 'ENG-1', 'beta/');
  assert.equal(r.status, 0, r.stderr);
  const e = sb.lc()['ENG-1'];
  assert.deepEqual([e.projectRel, e.projectAbs, e.workdirRel ?? null, e.branch ?? null, e.routePinned, e.state], ['beta', join(sb.home, 'beta'), null, null, true, 'triaging']);
  assert.ok(sb.events().some((ev) => /routed by hand to beta \(was alpha\), pinned/.test(ev.msg)));
  assert.equal(sb.run('route', 'ENG-1', '--unpin').status, 0);
  assert.equal(sb.lc()['ENG-1'].routePinned ?? null, null);
  assert.equal(sb.lc()['ENG-1'].projectRel, 'beta', 'unpinning moves nothing by itself');
});

test('route <ID> <dir> refuses: an unknown dir, an issue with a PR, an untracked issue', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x', projectRel: 'alpha', prUrl: 'https://example.test/pr/1' }, 'ENG-2': { state: 'coding', projectRel: 'alpha' } });
  const out = (r) => r.stdout + r.stderr;
  assert.match(out(sb.run('route', 'ENG-1', 'beta')), /already has a PR/);
  assert.match(out(sb.run('route', 'ENG-2', 'nowhere')), /No project dir "nowhere" inside the workspace root/);
  assert.match(out(sb.run('route', 'ENG-3', 'beta')), /No lifecycle entry for ENG-3/);
  assert.match(out(sb.run('route', 'ENG-2')), /Usage: issue-miner route/);
  assert.equal(sb.lc()['ENG-1'].projectRel, 'alpha');
  assert.equal(sb.lc()['ENG-2'].projectRel, 'alpha');
});

test('rerouteFor: labels re-route an issue, but not one routed by hand (said once per label target)', () => {
  const beta = { rel: 'beta', abs: '/w/beta' };
  const moved = rerouteFor('ENG-1', { projectRel: 'alpha', worktreePath: '/w/wt' }, beta, ['Beta']);
  assert.equal(moved.drop, true);
  assert.equal(moved.patch.projectRel, 'beta');
  assert.match(moved.say, /re-routed alpha → beta \(labels: Beta\)/);

  const pinned = rerouteFor('ENG-1', { projectRel: 'alpha', routePinned: true }, beta, ['Beta']);
  assert.equal(pinned.drop, undefined);
  assert.deepEqual(pinned.patch, { routePinnedNote: 'beta' });
  assert.match(pinned.say, /kept in alpha, routed by hand/);
  assert.deepEqual(rerouteFor('ENG-1', { projectRel: 'alpha', routePinned: true, routePinnedNote: 'beta' }, beta), { patch: {} });

  assert.deepEqual(rerouteFor('ENG-1', { projectRel: 'beta' }, beta), { patch: {} });
  assert.deepEqual(rerouteFor('ENG-1', { projectRel: 'alpha' }, null), { patch: {} });
});

test('route <ID> <dir>: the dir as typed — root-relative, with the root’s own name first, absolute, or relative to the current dir; never outside the root', () => {
  const sb = sandbox({ 'ENG-1': { state: 'coding', projectRel: 'alpha' } });
  const to = (...args) => { const r = sb.runIn(...args); assert.equal(r.status, 0, r.stdout + r.stderr); return sb.lc()['ENG-1'].projectRel; };
  assert.equal(to(undefined, 'route', 'ENG-1', `${basename(sb.home)}/beta`), 'beta');
  assert.equal(to(undefined, 'route', 'ENG-1', join(sb.home, 'alpha')), 'alpha');
  assert.equal(to(join(sb.home, 'alpha'), 'route', 'ENG-1', '../beta'), 'beta');
  const out = sb.run('route', 'ENG-1', dirname(sb.home));
  assert.notEqual(out.status, 0);
  assert.match(out.stdout + out.stderr, /inside the workspace root/);
  assert.equal(sb.lc()['ENG-1'].projectRel, 'beta');
});

test('rerouteFor: an issue with a PR is never re-routed by label (said once)', () => {
  const lc = { projectRel: 'alpha', prUrl: 'https://example.test/pr/9', worktreePath: '/w/wt' };
  const kept = rerouteFor('ENG-1', lc, { rel: 'beta', abs: '/w/beta' }, ['Beta']);
  assert.equal(kept.drop, undefined);
  assert.deepEqual(kept.patch, { routePinnedNote: 'beta' });
  assert.match(kept.say, /kept in alpha, where its PR is open \(https:\/\/example.test\/pr\/9\)/);
  assert.deepEqual(rerouteFor('ENG-1', { ...lc, routePinnedNote: 'beta' }, { rel: 'beta', abs: '/w/beta' }), { patch: {} });
});
