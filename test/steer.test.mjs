// Steering notes: `issue-miner steer` / `dismiss`, and the notes in every later stage prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'issue-miner.js');

function sandbox(lifecycle) {
  const home = mkdtempSync(join(tmpdir(), 'im-steer-'));
  const state = join(home, 'state');
  mkdirSync(state);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ workspaceRoot: home, teamKey: 'ENG', labelMap: {}, maxConcurrent: 0, usageGate: { enabled: false } }));
  writeFileSync(join(state, 'lifecycle.json'), JSON.stringify(lifecycle));
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ISSUE_MINER_HOME: home, ISSUE_MINER_CONFIG: join(home, 'config.json'), ISSUE_MINER_STATE_DIR: state, ISSUE_MINER_NO_NOTIFY: '1', LINEAR_API_KEY: 'lin_test' },
  });
  const notes = () => { try { return readFileSync(join(state, 'steer', 'ENG-1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { run, state, notes, lc: () => JSON.parse(readFileSync(join(state, 'lifecycle.json'), 'utf8')) };
}

test('steer: saves the note (default), lists it, keeps the state and what waits on you', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x', prUrl: 'https://example.test/pr/1', attention: 'final review: 1 finding left' } });
  const r = sb.run('steer', 'ENG-1', 'Keep the old endpoint;', 'drop the migration');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sb.notes().map((n) => [n.text, n.state]), [['Keep the old endpoint; drop the migration', 'pr-open']]);
  assert.equal(sb.lc()['ENG-1'].state, 'pr-open');
  assert.equal(sb.lc()['ENG-1'].attention, 'final review: 1 finding left');
  assert.match(sb.run('steer', 'ENG-1').stdout, /Keep the old endpoint; drop the migration/);
});

test('steer --then <agent stage>: moves there, clears what waited on you, waits for a slot', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x', attention: 'needs you' } });
  const r = sb.run('steer', 'ENG-1', '--then', 'pr-fixing', 'The finding is right: fix it');
  assert.equal(r.status, 0, r.stderr);
  const lc = sb.lc()['ENG-1'];
  assert.equal(lc.state, 'pr-fixing'); assert.equal(lc.attention ?? null, null); assert.equal(lc.awaitingSlot, true);
  assert.equal(sb.notes()[0].text, 'The finding is right: fix it');
});

test('steer --then fixing: a fresh fix-round budget, so the first finding is not already over the cap', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x', prUrl: 'https://example.test/pr/1', fixRound: 2 } });
  const r = sb.run('steer', 'ENG-1', '--then', 'fixing', 'Add a --tours-file option');
  assert.equal(r.status, 0, r.stderr);
  const lc = sb.lc()['ENG-1'];
  assert.equal(lc.state, 'fixing'); assert.equal(lc.fixRound, 0);
});

test('steer --then <stage outside the self-review loop>: the fix-round count is left alone', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x', fixRound: 2 } });
  assert.equal(sb.run('steer', 'ENG-1', '--then', 'pr-fixing', 'fix it').status, 0);
  assert.equal(sb.lc()['ENG-1'].fixRound, 2);
});

test('steer refuses bad input before saving anything', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x' } });
  assert.match(sb.run('steer', 'ENG-1', 'x', '--then', 'nowhere').stderr + sb.run('steer', 'ENG-1', 'x', '--then', 'nowhere').stdout, /Invalid --then "nowhere"/);
  assert.match(sb.run('steer', 'ENG-1', '--then', 'rerun', 'x').stdout + sb.run('steer', 'ENG-1', '--then', 'rerun', 'x').stderr, /no agent runs: pick the stage/);
  assert.deepEqual(sb.notes(), []);
});

test('dismiss: clears the needs-you line, nothing else', () => {
  const sb = sandbox({ 'ENG-1': { state: 'pr-open', title: 'x', attention: 'E2E QA could not test the change' } });
  assert.equal(sb.run('dismiss', 'ENG-1').status, 0);
  const lc = sb.lc()['ENG-1'];
  assert.equal(lc.attention ?? null, null); assert.equal(lc.state, 'pr-open');
});

test('prompts: the notes follow the issue into every stage, newest last; pr-fixing applies them', async () => {
  const state = mkdtempSync(join(tmpdir(), 'im-steer-p-'));
  process.env.ISSUE_MINER_STATE_DIR = state;
  const { addSteer, steerPromptLines } = await import('../dist/lib/steer.js');
  const { buildCodingPrompt, buildPrFixPrompt } = await import('../dist/lib/prompt.js');
  assert.deepEqual(steerPromptLines('ENG-7'), []);
  assert.throws(() => addSteer('ENG-7', '   '), /empty/);
  addSteer('ENG-7', 'Use the v2 client', 'coding');
  addSteer('ENG-7', 'Actually keep v1\nfor now', 'pr-open');
  const lines = steerPromptLines('ENG-7');
  assert.match(lines.join('\n'), /newest note wins/);
  assert.match(lines.at(-1), /during pr-open\] Actually keep v1\n {2}for now$/);
  const issue = { identifier: 'ENG-7', title: 't', description: 'd', url: 'u', labels: [], state: 'Todo', comments: [] };
  assert.match(buildCodingPrompt(issue, { projectRel: 'p', steerLines: lines }), /Use the v2 client[\s\S]*Actually keep v1/);
  assert.match(buildPrFixPrompt(issue, { projectRel: 'p', steerLines: lines, prUrl: 'x' }), /apply it even when the PR has no new comments/);
  assert.doesNotMatch(buildPrFixPrompt(issue, { projectRel: 'p', prUrl: 'x' }), /newest note/);
});
