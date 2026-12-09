// opening-pr ends with no PR because the push failed (a pre-push hook): issue-miner pushes the
// branch itself, so the hook's error reaches a person once, instead of the stage looping.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor } from './helpers/e2e.mjs';

const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test('pre-push hook fails: one "needs you" with the hook output, no PR, no loop', async () => {
  const t = setup({ extraEnv: { FAKE_NO_PR: '1', FAKE_PREPUSH_FAIL: '1' } });
  roots.push(t.root);
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().attention?.includes('could not be pushed') ? t.lifecycle() : null), 60_000, 'push failure handed over');
  assert.equal(lc.state, 'opening-pr');
  assert.ok(lc.session.exitedAt, 'the exit is recorded as handled: the supervisor will not replay it');
  const out = /Output in (\S+)\./.exec(lc.attention)[1];
  assert.match(readFileSync(out, 'utf8'), /error TS2304: Cannot find name 'CartType'/);
  assert.match(lc.attention, /pre-push hook failed/);
  assert.equal(t.stagesSeen().filter((s) => s.startsWith('STAGE: OPEN PR')).length, 1, 'opened once, not retried into the same hook');
});

test('no PR and the branch never pushed: issue-miner pushes it and the session tries once more, then a person', async () => {
  const t = setup({ extraEnv: { FAKE_NO_PR: '1', FAKE_AGENT_NO_PUSH: '1' } });
  roots.push(t.root);
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().attention?.includes('no PR found') ? t.lifecycle() : null), 60_000, 'no PR after the retry');
  assert.equal(lc.state, 'opening-pr');
  assert.equal(t.stagesSeen().filter((s) => s.startsWith('STAGE: OPEN PR')).length, 2, 'exactly one retry');
  assert.ok(lc.session.exitedAt);
  const ev = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
  assert.match(ev, /was not on origin — pushed it; opening the PR once more/);
});
