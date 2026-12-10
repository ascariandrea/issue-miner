// Deterministic checks before any LLM review: issue-miner runs the repo's lint / test commands
// after coding and fixing; a failure goes back to fixing with the output, a pass is handed to
// the reviewer so it does not run them again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCommands, runChecks, checkFindings, describeChecks, checksPassedLines, installCommand } from '../lib/checks.js';
import { buildReviewPrompt, buildReReviewPrompt } from '../lib/prompt.js';
import { setup, waitFor, sh } from './helpers/e2e.mjs';

test('checks: per-repo commands, "*" fallback, off when disabled', () => {
  const cfg = { checks: { enabled: true, commands: { api: ['pnpm lint'], '*': ['make test'] } } };
  assert.deepEqual(checkCommands(cfg, '/w/api'), ['pnpm lint']);
  assert.deepEqual(checkCommands(cfg, '/w/web'), ['make test']);
  assert.deepEqual(checkCommands({ checks: { ...cfg.checks, enabled: false } }, '/w/api'), []);
  assert.deepEqual(checkCommands({ checks: { enabled: true, commands: {} } }, '/w/api'), []);
});

test('checks: stop at the first failure, keep its output tail, findings for the fixer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-checks-'));
  sh(dir, 'git', ['init', '-q']);
  sh(dir, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  const res = runChecks(dir, ['true', 'echo first; echo "boom: x.ts:3" >&2; exit 2', 'echo never'], { timeoutSec: 10 });
  assert.equal(res.ok, false);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[1].rc, 2);
  assert.match(res.results[1].tail, /boom: x\.ts:3/);
  assert.match(res.head, /^[0-9a-f]{40}$/);
  const [f] = checkFindings(res);
  assert.equal(f.severity, 'blocking');
  assert.match(f.problem, /failed \(exit 2\)/);
  assert.match(f.suggestion, /boom: x\.ts:3/);
  assert.match(describeChecks(res), /`true` ✓ \d+s, .*✗ \(exit 2\)/);
  const slow = runChecks(dir, ['sleep 5'], { timeoutSec: 1 });
  assert.equal(slow.results[0].timedOut, true);
  rmSync(dir, { recursive: true, force: true });
});

test('checks: a pass on this commit tells the reviewer not to re-run them', () => {
  const last = { ok: true, head: 'a'.repeat(40), results: [{ cmd: 'pnpm lint', rc: 0 }] };
  assert.equal(checksPassedLines(last, 'b'.repeat(40)).length, 0, 'another commit: nothing');
  assert.equal(checksPassedLines({ ...last, ok: false }, last.head).length, 0);
  const lines = checksPassedLines(last, last.head);
  const issue = { identifier: 'ENG-1', title: 't', description: 'd', labels: [] };
  assert.match(buildReviewPrompt(issue, { projectRel: 'x', reviewPath: '/r', checksPassedLines: lines }), /already ran these checks .* `pnpm lint`\. Do not run them again/);
  const rr = buildReReviewPrompt(issue, { projectRel: 'x', reviewPath: '/r', fixRound: 1, lastReview: { round: 0, head: 'c'.repeat(40), findings: [] }, checksPassedLines: lines });
  assert.match(rr, /6\. issue-miner already ran these checks/);
  assert.doesNotMatch(rr, /run the unit tests of the files the fixes touched/);
});

test('e2e: checks fail after coding → fixing (no review), pass after the fix → review told not to re-run them', async () => {
  const counter = join(mkdtempSync(join(tmpdir(), 'im-checks-n-')), 'n');
  const cmd = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; [ "$n" -ge 1 ] || { echo "lint: 1 error in src/a.ts"; exit 1; }`;
  const t = setup({ extraConfig: { qa: { enabled: false }, checks: { commands: { '*': [cmd] } } } });
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' ? t.lifecycle() : null), 60_000, 'pr-open');
  const states = lc.history.map((h) => h.state);
  assert.deepEqual(states.slice(states.indexOf('coding'), states.indexOf('coding') + 3), ['coding', 'fixing', 'reviewing']);
  assert.equal(lc.lastChecks.ok, true);
  const seen = t.stagesSeen();
  assert.ok(seen.includes('STAGE: FIX  (round 0)'));
  const prompts = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8');
  assert.match(prompts, /lint: 1 error in src\/a\.ts/, 'the fixer got the check output');
  assert.match(prompts, /already ran these checks/);
  const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
  assert.match(events, /checks failed: .* → fixing \(round 1\), no review on a red tree/);
  assert.match(events, /checks passed/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('installCommand: auto from the lockfile, off, a command, per repo dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'checks-install-'));
  assert.equal(installCommand({}, '/r/shop', dir), null, 'no lockfile, nothing to install');
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
  assert.equal(installCommand({}, '/r/shop', dir), 'pnpm install --frozen-lockfile --prefer-offline');
  assert.equal(installCommand({ checks: { install: false } }, '/r/shop', dir), null);
  assert.equal(installCommand({ checks: { install: 'make deps' } }, '/r/shop', dir), 'make deps');
  assert.equal(installCommand({ checks: { install: { shop: 'pnpm i', '*': false } } }, '/r/shop', dir), 'pnpm i');
  assert.equal(installCommand({ checks: { install: { shop: 'pnpm i', '*': false } } }, '/r/api', dir), null);
});
