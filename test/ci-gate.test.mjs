// The PR's CI before E2E QA: wait while it runs, fix it when red, go ahead when green or absent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyChecks, ciGate, writeCiFinding, prChecks, runIdOf } from '../dist/lib/ci-gate.js';

const ok = (name = 'test') => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' });
const bad = (name = 'test', url = 'https://github.com/acme/demo/actions/runs/9/job/1') => ({ name, status: 'COMPLETED', conclusion: 'FAILURE', url });
const running = (name = 'e2e') => ({ name, status: 'IN_PROGRESS', conclusion: null });
const MIN = 60_000;
const lc = (extra = {}) => ({ prUrl: 'https://github.com/acme/demo/pull/1', ...extra });
const gate = (checks, l = lc(), qa = {}, now = 0) => ciGate(l, qa, { fetch: () => ({ head: 'abcdef1234', checks }), now });

test('classifyChecks: a failure wins over running checks; skipped / cancelled ones are no verdict', () => {
  assert.equal(classifyChecks([ok(), running(), bad()]).kind, 'fail');
  assert.equal(classifyChecks([ok(), running()]).kind, 'wait');
  assert.equal(classifyChecks([ok(), { name: 'release', status: 'COMPLETED', conclusion: 'SKIPPED' }]).kind, 'pass');
  assert.equal(classifyChecks([{ name: 'x', status: 'COMPLETED', conclusion: 'CANCELLED' }]).kind, 'none');
  assert.equal(classifyChecks([]).kind, 'none');
  assert.equal(classifyChecks([ok(), bad('release / deploy')], ['^release']).kind, 'pass', 'ignored checks never block');
});

test('ciGate: green goes; running waits up to ciWaitMin; no checks wait only the grace period', () => {
  assert.equal(gate([ok()]).kind, 'go');
  assert.equal(gate([running()]).kind, 'wait');
  const since = { ciWait: { head: 'abcdef1234', since: new Date(0).toISOString() } };
  assert.equal(gate([running()], lc(since), {}, 29 * MIN).kind, 'wait');
  const late = gate([running()], lc(since), {}, 31 * MIN);
  assert.deepEqual([late.kind, /after 30 min — QA goes ahead/.test(late.reason)], ['go', true]);
  assert.equal(gate([], lc(since), {}, 2 * MIN).kind, 'wait', 'checks may not be registered yet');
  assert.equal(gate([], lc(since), {}, 4 * MIN).kind, 'go', 'a repo without CI');
  // A new head restarts the clock.
  assert.equal(gate([running()], lc({ ciWait: { head: 'other', since: new Date(0).toISOString() } }), {}, 60 * MIN).kind, 'wait');
});

test('ciGate: red CI is a fix round, until ciFixRounds; off with waitForCi: false or without a PR', () => {
  const g = gate([bad('ci / test')]);
  assert.equal(g.kind, 'fix');
  assert.match(g.reason, /^CI fails on abcdef1: ci \/ test$/);
  assert.equal(gate([bad()], lc({ ciFixRound: 2 })).kind, 'human');
  assert.equal(gate([bad()], lc({ ciFixRound: 2 }), { ciFixRounds: 3 }).kind, 'fix');
  assert.equal(gate([bad()], lc(), { waitForCi: false }).kind, 'go');
  assert.equal(gate([bad()], { prUrl: null }).kind, 'go');
  assert.equal(ciGate(lc(), {}, { fetch: () => null }).kind, 'go', 'gh unreadable: QA goes ahead');
});

test('writeCiFinding: the failed checks lead the review file, with how to read their logs; old blocking/CI findings go', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'ci-finding-')), 'ENG-1.json');
  writeFileSync(path, JSON.stringify({ round: 2, issues: [
    { severity: 'nit', problem: 'a nit' }, { severity: 'blocking', problem: 'old' }, { source: 'ci', severity: 'should-fix', problem: 'old ci' },
  ] }));
  const review = writeCiFinding('ENG-1', lc(), { head: 'abcdef1234', failed: [bad('ci / test'), bad('ci / e2e', 'https://github.com/acme/demo/actions/runs/9/job/2')] }, { path });
  assert.equal(review.round, 3);
  assert.equal(review.severity, 'blocking');
  assert.deepEqual(review.issues.map((i) => i.problem.slice(0, 20)), ["The PR's CI fails on", 'a nit']);
  assert.match(review.issues[0].problem, /ci \/ test \(https:\/\/github\.com\/acme\/demo\/actions\/runs\/9\/job\/1\); ci \/ e2e/);
  assert.match(review.issues[0].suggestion, /`gh run view 9 -R acme\/demo --log-failed`/);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), review);
});

test('prChecks: check runs and commit statuses alike, with their links', () => {
  const out = JSON.stringify({ headRefOid: 'h', statusCheckRollup: [
    { __typename: 'CheckRun', name: 'test', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://x/actions/runs/5/job/6' },
    { __typename: 'StatusContext', context: 'deploy/preview', state: 'PENDING', targetUrl: 'https://preview' },
  ] });
  const pr = prChecks('u', { run: () => ({ status: 0, stdout: out }) });
  assert.deepEqual(pr.checks, [
    { name: 'ci / test', status: 'COMPLETED', conclusion: 'FAILURE', url: 'https://x/actions/runs/5/job/6' },
    { name: 'deploy/preview', status: 'IN_PROGRESS', conclusion: null, url: 'https://preview' },
  ]);
  assert.equal(prChecks('u', { run: () => ({ status: 1 }) }), null);
  assert.equal(runIdOf('https://x/actions/runs/5/job/6'), '5');
});
