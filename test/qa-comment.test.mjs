// QA results on a PR: never twice (qa-comment vs the run's own --comment), never a BLOCKED one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseQaLog } from '../dist/lib/qa.js';
import { commentStatus } from '../dist/lib/jobs.js';
import { BIN, PKG } from './helpers/e2e.mjs';
import { isolatedEnv } from './helpers/isolated-env.mjs';

function qaLog(verdict, scenarios) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-log-'));
  const p = join(dir, 'run.log');
  writeFileSync(p, `exit=0 verdict=${verdict} artifacts=${dir}\n----- REPORT -----\nSCENARIOS\n${scenarios.map((s) => `- ${s}`).join('\n')}\n`);
  return p;
}

test('a run with scenarios blocked by the env is BLOCKED, whatever the agent graded; NOT TESTABLE alone stays PARTIAL; a real FAIL stays FAIL', () => {
  const blocked = parseQaLog(qaLog('PARTIAL', [
    'PASS 1. rooms list', 'PASS 2. mute toggle',
    'BLOCKED 3. save fields: HTTP 400, the env api still runs main', 'BLOCKED 4. reload', 'BLOCKED 5. a', 'BLOCKED 6. b',
    'NOT TESTABLE 7. no data', 'NOT TESTABLE 8. no data', 'NOT TESTABLE 9. no data',
  ]), 0);
  assert.equal(blocked.verdict, 'BLOCKED');
  assert.equal(blocked.agentVerdict, 'PARTIAL');
  assert.match(blocked.blockedReason, /^4 scenario\(s\) blocked by the environment \(graded PARTIAL by the agent\): 3\. save fields: HTTP 400/);

  const gaps = parseQaLog(qaLog('PARTIAL', ['PASS 1. a', 'NOT TESTABLE 2. no test data']), 0);
  assert.equal(gaps.verdict, 'PARTIAL');
  assert.equal(gaps.agentVerdict, undefined);

  const bug = parseQaLog(qaLog('FAIL', ['FAIL 1. wrong total', 'BLOCKED 2. env']), 0);
  assert.equal(bug.verdict, 'FAIL');
});

test('commentStatus: pending while the session runs or just launched, posted with its URL, failed otherwise', () => {
  const job = (extra = {}) => ({ commentSession: 'job-x-comment', commentStartedAt: '2026-12-10T10:00:00Z', ...extra });
  const at = (iso) => () => Date.parse(iso);
  const no = () => null;
  assert.equal(commentStatus({ result: {} }), null, 'nothing asked to post');
  assert.equal(commentStatus(job(), { live: () => ({ pid: 1 }) }).state, 'pending');
  assert.equal(commentStatus(job(), { live: no, log: no, now: at('2026-12-10T10:01:00Z') }).state, 'pending', 'just launched, no log yet');
  assert.equal(commentStatus(job(), { live: no, log: no, now: at('2026-12-10T11:00:00Z') }).state, 'failed');
  const posted = commentStatus(job(), { live: no, log: () => '/l', result: () => 'Posted the QA result: https://github.com/acme/my/pull/1089#issuecomment-123 (PASS).' });
  assert.deepEqual([posted.state, posted.url], ['posted', 'https://github.com/acme/my/pull/1089#issuecomment-123']);
  assert.equal(commentStatus(job(), { live: no, log: () => '/l', result: () => 'The comment could not be posted: gh auth failed.' }).state, 'failed');
  // The run's own --comment post is recorded on the result.
  assert.equal(commentStatus({ result: { commentSession: 's' }, finishedAt: '2026-12-10T10:00:00Z' }, { live: () => ({}) }).state, 'pending');
});

test('qa-comment refuses while the run\'s own post is pending, pointing at --force', () => {
  const state = mkdtempSync(join(tmpdir(), 'qa-comment-state-'));
  mkdirSync(join(state, 'jobs'), { recursive: true });
  const id = 'job-qa-demo-1-abc';
  writeFileSync(join(state, 'jobs', `${id}.json`), JSON.stringify({
    id, kind: 'qa', state: 'done', phase: 'finished', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    pr: { repo: 'acme/demo', number: 1, url: 'https://github.com/acme/demo/pull/1', title: 't' },
    options: { comment: true },
    result: { verdict: 'PASS', runDir: state, commentSession: `${id}-spec-pr` },
  }));
  const env = isolatedEnv({ state });
  const res = spawnSync('node', [BIN, 'qa-comment', id], { cwd: PKG, env, encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /being posted now .* --force posts it again/);
});
