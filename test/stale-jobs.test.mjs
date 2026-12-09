// One-off jobs whose process died without reporting (killed, reboot) get
// reaped outside `watch`, and `done <job-id>` clears one by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolated-env.mjs';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(PKG, 'bin', 'issue-miner.js');

// A pid that surely belongs to no process any more.
const deadPid = () => spawnSync('true').pid;

function setup(jobs) {
  const state = mkdtempSync(join(tmpdir(), 'issue-miner-stale-jobs-'));
  mkdirSync(join(state, 'jobs'), { recursive: true });
  for (const job of jobs) writeFileSync(join(state, 'jobs', `${job.id}.json`), JSON.stringify(job));
  const env = isolatedEnv({ state });
  return {
    cli: (...args) => spawnSync('node', [BIN, ...args], { cwd: PKG, env, encoding: 'utf8' }),
    job: (id) => JSON.parse(readFileSync(join(state, 'jobs', `${id}.json`), 'utf8')),
  };
}

const qaJob = (id, pid, createdAt = '2026-11-19T10:38:00Z') => ({
  id, kind: 'qa', phase: 'qa-running', state: 'running', createdAt,
  pr: { repo: 'acme/api', number: 756, url: 'https://github.com/acme/api/pull/756', title: 'CORS' },
  options: {}, pid: null, qa: { pid, startedAt: createdAt },
});

test('status reaps a job whose process is gone and no longer lists it as running', () => {
  const t = setup([
    qaJob('job-qa-api-756-dead', deadPid()),
    qaJob('job-qa-api-756-alive', process.pid, '2026-11-19T11:00:00Z'),
  ]);
  const res = t.cli('status');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Running \(1\)/);
  assert.doesNotMatch(res.stdout, /process gone/);

  const dead = t.job('job-qa-api-756-dead');
  assert.equal(dead.state, 'failed');
  assert.equal(dead.phase, 'finished');
  assert.equal(dead.result.reason, 'the qa-running process vanished without reporting (killed or machine slept)');
  assert.equal(t.job('job-qa-api-756-alive').state, 'running', 'a live job is left alone');
});

test('jobs reaps a vanished job too', () => {
  const t = setup([qaJob('job-qa-api-756-dead', deadPid())]);
  const res = t.cli('jobs');
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /process gone/);
  assert.match(res.stdout, /job-qa-api-756-dead\s+failed/);
  assert.equal(t.job('job-qa-api-756-dead').state, 'failed');
});

test('done <job-id> marks an unfinished job failed', () => {
  const t = setup([qaJob('job-qa-api-756-stuck', process.pid)]);
  const res = t.cli('done', 'job-qa-api-756-stuck');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Marked job-qa-api-756-stuck failed/);
  assert.match(res.stdout, /still running/, 'warns when the process is alive');
  const job = t.job('job-qa-api-756-stuck');
  assert.equal(job.state, 'failed');
  assert.match(job.result.reason, /marked finished by hand/);

  const again = t.cli('done', 'job-qa-api-756-stuck');
  assert.match(again.stdout, /already finished/);
  assert.notEqual(t.cli('done', 'job-qa-my-1-nope').status, 0, 'unknown job id is an error');
});
