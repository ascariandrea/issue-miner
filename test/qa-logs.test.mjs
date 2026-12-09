// `issue-miner logs <ID> --qa`: the QA run log plus the QA agent's own session (its run dir's
// events.jsonl), rendered like a session log; -f stops by itself once the run is over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers/e2e.mjs';

test('logs --qa shows the QA agent session next to the run log; -f ends with the run', () => {
  const runs = mkdtempSync(join(tmpdir(), 'im-qa-runs-'));
  const t = setup({ extraEnv: { ISSUE_MINER_QA_RUNS_DIR: runs } });
  const runId = '20261201-161333-qa-feature-eng-1-1';
  mkdirSync(join(runs, runId), { recursive: true });
  writeFileSync(join(runs, runId, 'events.jsonl'), [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Checking the newsletter flow.' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm test -g "6 authenticated"' } }] } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  mkdirSync(join(t.state, 'qa'), { recursive: true });
  const runLog = join(t.state, 'qa', 'ENG-1-run.log');
  writeFileSync(runLog, `QA run ${runId} started (env qa/ui)\n`);
  const write = (lc) => writeFileSync(join(t.state, 'lifecycle.json'), JSON.stringify({ 'ENG-1': { title: 'Demo', history: [], ...lc } }));

  write({ state: 'qa-running', qa: { verdict: 'RUNNING', logPath: runLog } });
  const once = t.cliRaw('logs', 'ENG-1', '--qa');
  assert.equal(once.status, 0, once.stderr);
  assert.match(once.stdout, /── QA run/);
  assert.match(once.stdout, /QA run 20261201-161333-qa-feature-eng-1-1 started/);
  assert.match(once.stdout, /── QA agent session/);
  assert.match(once.stdout, /Checking the newsletter flow\./);
  assert.match(once.stdout, /▸ \$ pnpm test -g "6 authenticated"/);

  // The run is over: -f prints everything, says so, and exits instead of following.
  // A finished run keeps only its result (verdict, runDir), not the run log path.
  write({ state: 'pr-open', qa: { verdict: 'PASS', runDir: join(runs, runId) } });
  const done = t.cliRaw('logs', 'ENG-1', '--qa', '-f');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /Checking the newsletter flow\./);
  assert.doesNotMatch(done.stdout, /following the QA/);
  assert.match(done.stdout, /QA already over: PASS/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(runs, { recursive: true, force: true });
});
