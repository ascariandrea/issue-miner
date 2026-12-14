/**
 * Offline end-to-end runs of the lifecycle with fake external tools (see
 * test/helpers/e2e.mjs), QA through the default "command" adapter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setup, sh, waitFor, stateDump, BIN, PKG, removeRoot } from './helpers/e2e.mjs';

test('full lifecycle runs unattended through QA fail → fix → pass', async () => {
  const t = setup();
  t.cli('start');

  const lc = await waitFor(() => {
    const cur = t.lifecycle();
    return cur.state === 'pr-open' && cur.qa?.verdict === 'PASS' ? cur : null;
  }, 60_000, 'pr-open with QA PASS');

  assert.deepEqual(lc.history.map((h) => h.state), [
    'coding', 'reviewing', 'opening-pr', 'qa-briefing', 'qa-running',
    'qa-fixing', 'qa-briefing', 'qa-running', 'final-reviewing', 'pr-open',
  ]);
  assert.equal(lc.prUrl, 'https://github.com/acme/demo/pull/1');
  assert.equal(lc.qaRound, 1);
  assert.equal(lc.reviewSummary, 'clean');
  assert.equal(lc.branch, 'feature/eng-1');
  assert.ok(existsSync(join(lc.workdirAbs, 'index.js')), 'worktree has the project files');
  assert.equal(sh(lc.worktreePath, 'git', ['branch', '--show-current']), 'feature/eng-1');
  assert.equal(sh(t.demo, 'git', ['branch', '--show-current']), 'main', 'developer checkout untouched');

  const qaArgs = readFileSync(t.runs, 'utf8').trim().split('\n');
  assert.equal(qaArgs.length, 2);
  assert.equal(qaArgs[0], 'pr=https://github.com/acme/demo/pull/1 issue=ENG-1 branch=feature/eng-1 budget=1 -- verify the change');

  assert.deepEqual(t.stagesSeen(), [
    'STAGE: CODING', 'STAGE: REVIEW  (round 0)', 'STAGE: OPEN PR',
    'STAGE: QA BRIEFING  (QA round 0)', 'STAGE: QA FIX  (round 1)', 'STAGE: QA BRIEFING  (QA round 1)',
    'STAGE: FINAL REVIEW  (before the PR goes to the developer)',
  ]);
  assert.equal(existsSync(join(t.state, 'active', 'ENG-1.json')), false, 'no session left active');

  // Activity feed: every transition and launch, from whichever process made it.
  const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events.filter((e) => e.type === 'state').map((e) => e.to), lc.history.map((h) => h.state));
  assert.equal(events.filter((e) => e.type === 'launch').length, 9, '7 agent sessions (the final review included) + 2 QA runs');
  assert.ok(events.some((e) => e.type === 'info' && /verdict FAIL/.test(e.msg)));

  assert.match(t.cli('status'), /In flight \(1\)[\s\S]*ENG-1\s+pr-open[\s\S]*Recent activity/);
  const logs = t.cli('logs', 'ENG-1', '--all');
  assert.equal((logs.match(/── ENG-1 demo#1 <https:\/\/github\.com\/acme\/demo\/pull\/1> · /g) ?? []).length, 7, 'one header per session, with its PR');
  assert.ok(events.some((e) => e.msg === 'PR opened: https://github.com/acme/demo/pull/1'), 'PR opened event');
  assert.match(logs, /qa-fixing/);

  const summary = t.cli('summary', '--since', '1h');
  assert.match(summary, /PRs opened \(1\)\s+demo#1\s+https:\/\/github\.com\/acme\/demo\/pull\/1/);
  assert.match(summary, /Linear issues \(1 worked on[\s\S]*ENG-1\s+https:\/\/linear\.app\/x\/issue\/ENG-1[\s\S]*PR demo#1 · QA PASS/);
  assert.ok(readdirSync(join(t.state, 'summaries')).some((f) => f.endsWith('.md')), 'markdown summary saved');
  removeRoot(t.root);
});

test('a PR closed without merging: reconcile moves the issue to closed and cleans up', async () => {
  const t = setup();
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? true : null), 60_000, 'pr-open');
  const wt = t.lifecycle().worktreePath;
  const open = spawnSync('node', [BIN, 'reconcile'], { cwd: PKG, env: t.env, encoding: 'utf8' });
  assert.match(open.stdout, /ENG-1: pr-open, PR open/);
  const res = spawnSync('node', [BIN, 'reconcile'], { cwd: PKG, env: { ...t.env, FAKE_PR_STATE: 'CLOSED' }, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ENG-1: pr-open → closed/);
  assert.equal(t.lifecycle().state, 'closed');
  assert.equal(existsSync(wt), false, 'worktree removed');
  removeRoot(t.root);
});

test('reconcile drops a queue entry of an issue already tracked, keeps the others', async () => {
  const t = setup({ extraQueued: ['ENG-2'] });
  t.cli('start', 'ENG-1');
  await waitFor(() => (t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'pr-open');
  // A second watcher saved a queue.json read before ENG-1 started.
  const queuePath = join(t.state, 'queue.json');
  const queue = JSON.parse(readFileSync(queuePath, 'utf8'));
  queue.items.push({ id: 'uuid-ENG-1', identifier: 'ENG-1', title: 'stale', projectRel: 'demo/api', labels: [], blockedBy: [] });
  writeFileSync(queuePath, JSON.stringify(queue));
  const res = spawnSync('node', [BIN, 'reconcile'], { cwd: PKG, env: t.env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ENG-1: dropped from the queue \(already tracked\)/);
  const ids = JSON.parse(readFileSync(queuePath, 'utf8')).items.map((i) => i.identifier);
  assert.deepEqual(ids, ['ENG-2'], 'the untracked one stays queued');
  assert.equal(t.lifecycle().state, 'pr-open');
  removeRoot(t.root);
});

test('plan gate waits for approval; a crashing stage halts and asks for a human', async () => {
  const t = setup({ planGate: true, crashOn: 'STAGE: REVIEW' });
  t.cli('start');

  await waitFor(() => t.lifecycle().state === 'awaiting-approval', 20_000, 'awaiting-approval');
  assert.ok(existsSync(join(t.state, 'plans', 'ENG-1.md')), 'plan written');
  assert.deepEqual(t.stagesSeen(), ['STAGE: PLANNING'], 'nothing runs before approval');

  t.cli('approve', 'ENG-1');
  const lc = await waitFor(() => {
    const cur = t.lifecycle();
    return cur.attention ? cur : null;
  }, 30_000, 'attention after crash');

  assert.equal(lc.state, 'reviewing', 'no auto-advance past a failed stage');
  assert.match(lc.attention, /reviewing session exited with code 1/);
  assert.deepEqual(t.stagesSeen(), ['STAGE: PLANNING', 'STAGE: CODING', 'STAGE: REVIEW  (round 0)']);
  assert.equal(existsSync(join(t.state, 'active', 'ENG-1.json')), false, 'slot freed');
  removeRoot(t.root);
});

for (const [verdict, posted] of [['BLOCKED', false], ['ERROR', false], ['PASS', true]]) {
  test(`qa.report: a ${verdict} result is ${posted ? '' : 'not '}posted on the PR`, async () => {
    const t = setup({ qa: { report: { enabled: true } }, extraEnv: { FAKE_QA_VERDICT: verdict } });
    t.cli('start');
    const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict !== 'RUNNING' ? t.lifecycle() : null), 60_000, 'pr-open');
    assert.equal(lc.qa.verdict, verdict);
    const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
    assert.equal(/posting the QA result/.test(events), posted);
    if (!posted) assert.ok(lc.attention, 'needs you');
    removeRoot(t.root);
  });
}

for (const [verdict, expected] of [['already-done', 'done'], ['on-hold', 'on-hold'], ['implement', 'pr-open']]) {
  test(`triage "${verdict}" → ${expected}`, async () => {
    const t = setup({ triage: verdict });
    t.cli('start');
    const lc = await waitFor(() => {
      const cur = t.lifecycle();
      return cur.state === expected && !existsSync(join(t.state, 'active', 'ENG-1.json')) ? cur : null;
    }, 60_000, expected);
    assert.equal(lc.history[0].state, 'triaging');
    assert.equal(lc.triage.verdict, verdict);
    if (verdict === 'implement') {
      assert.deepEqual(lc.history.slice(0, 3).map((h) => h.state), ['triaging', 'coding', 'reviewing']);
    } else {
      assert.equal(t.stagesSeen().length, 1, 'nothing runs after triage');
      // Cleanup runs right after the state change, so the removal may land a moment later.
      await waitFor(() => (existsSync(lc.worktreePath) ? null : true), 10_000, 'worktree removed');
    }
    if (verdict === 'on-hold') assert.match(lc.attention, /on hold: Jane fixed it in the admin panel/);
    if (verdict === 'already-done') assert.equal(lc.attention, null);

    // The agent sees the discussion and the links, and is told not to write to Linear.
    const prompt = t.stagesSeen().length === 1 ? readFileSync(join(t.root, 'last-prompt.txt'), 'utf8') : '';
    if (prompt) {
      assert.match(prompt, /Linear comments \(1, oldest first\):\n- Jane Doe \(2026-10-14\): done, it was a query on the admin panel/);
      assert.match(prompt, /Linked on the issue:\n- Fix PR: https:\/\/github\.com\/acme\/demo\/pull\/7/);
      assert.match(prompt, /Do NOT write to Linear/);
    }
    if (verdict === 'already-done') assert.match(t.cli('summary', '--since', '1h'), /Closed as already done \(1\)\s+ENG-1/);
    removeRoot(t.root);
  });
}

test('watch --only drives one issue, ignores the rest, and exits when it lands', async () => {
  // The triage takes 3 s: an instant one can finish before the watch window opens, and the
  // session summary (that window only) would be empty.
  const t = setup({ triage: 'already-done', extraQueued: ['ENG-2'], extraEnv: { FAKE_AGENT_DELAY_S: '3' } });
  t.cli('start', 'ENG-1');
  const res = spawnSync('node', [BIN, 'watch', '--only', 'eng-1', '--interval', '2', '--no-notify'], {
    cwd: PKG, env: t.env, encoding: 'utf8', timeout: 90_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /only=ENG-1/);
  assert.match(res.stdout, /ENG-1 finished \(done\) — stopping\./);
  assert.match(res.stdout, /Closed as already done \(1\)\s+ENG-1/);
  assert.doesNotMatch(res.stdout, /ENG-2/, 'the other issue is never shown');
  assert.equal(t.lifecycle().state, 'done');
  const all = JSON.parse(readFileSync(join(t.state, 'lifecycle.json'), 'utf8'));
  assert.equal(all['ENG-2'], undefined, 'the other issue never started');
  removeRoot(t.root);
});

test('watch --only stops once the issue waits on a person (PR open after QA), not only on merge', async () => {
  const t = setup();
  t.cli('start', 'ENG-1');
  const res = spawnSync('node', [BIN, 'watch', '--only', 'eng-1', '--interval', '2', '--no-notify'], {
    cwd: PKG, env: t.env, encoding: 'utf8', timeout: 90_000,
  });
  assert.equal(res.status, 0, `${res.stdout.slice(-3000)}\n${stateDump(t.state)}`);
  assert.match(res.stdout, /ENG-1 waiting on you \(pr-open, QA PASS\) — stopping\./);
  assert.equal(t.lifecycle().state, 'pr-open', 'still open: nothing was merged');
  removeRoot(t.root);
});

test('watch --only --until handoff exits 10 with a RESULT line at pr-open; wait agrees; --help never runs watch', async () => {
  const t = setup();
  t.cli('start', 'ENG-1');
  const res = spawnSync('node', [BIN, 'watch', '--only', 'eng-1', '--until', 'handoff', '--interval', '2', '--no-notify'], {
    cwd: PKG, env: t.env, encoding: 'utf8', timeout: 90_000,
  });
  assert.equal(res.status, 10, res.stderr);
  assert.match(res.stdout, /ENG-1 PR ready for your review \/ merge \(pr-open, QA PASS\)/);
  assert.match(res.stdout, /^RESULT ENG-1 pr-ready state=pr-open pr=\S+ qa=PASS$/m);

  // Already there: wait returns at once, same line and code, launching nothing.
  const wait = spawnSync('node', [BIN, 'wait', 'ENG-1', '--interval', '1'], { cwd: PKG, env: t.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(wait.status, 10, wait.stderr);
  assert.match(wait.stdout, /^RESULT ENG-1 pr-ready state=pr-open/m);
  // Not merged yet: --until merged times out with 124.
  const late = spawnSync('node', [BIN, 'wait', 'ENG-1', '--until', 'merged', '--interval', '1', '--timeout', '2s'], { cwd: PKG, env: t.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(late.status, 124, late.stderr);
  assert.match(late.stdout, /^RESULT ENG-1 timeout state=pr-open$/m);

  const help = spawnSync('node', [BIN, 'watch', '--help'], { cwd: PKG, env: t.env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Commands:/);
  assert.doesNotMatch(help.stdout, /issue-miner watch\s+team=/, 'no watch started');
  assert.equal(spawnSync('node', [BIN, 'watch', '--until', 'pr-open'], { cwd: PKG, env: t.env, encoding: 'utf8' }).status, 1, '--until needs --only');
  removeRoot(t.root);
});

test('watch: a failing Linear poll does not stop local work (a stage waiting for a slot is still launched)', async () => {
  const t = setup();
  t.cli('start', 'ENG-1');
  await waitFor(() => (t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'ENG-1 pr-open');
  // Let ENG-1's last on-exit finish writing, then put it back in review, waiting for a slot
  // (what a slow runner hit: the stage that ended while slots were full).
  await waitFor(() => (!readdirSync(join(t.state, 'active')).some((f) => f.endsWith('.json')) ? true : null), 30_000, 'no active session');
  const file = join(t.state, 'lifecycle.json');
  const all = JSON.parse(readFileSync(file, 'utf8'));
  all['ENG-1'] = { ...all['ENG-1'], state: 'reviewing', awaitingSlot: true, session: null };
  writeFileSync(file, JSON.stringify(all, null, 2));
  // LINEAR_API_KEY is 'test': every Linear poll fails. Only the watch loop relaunches a slot waiter.
  const res = spawnSync('node', [BIN, 'watch', '--only', 'eng-1', '--until', 'handoff', '--interval', '1', '--no-notify'], {
    cwd: PKG, env: { ...t.env, LINEAR_API_KEY: 'lin_api_invalid' }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(res.status, 10, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /Linear poll failed \(local work goes on\)/);
  assert.match(res.stdout, /^RESULT ENG-1 pr-ready state=pr-open/m);
  removeRoot(t.root);
});

test('fair slots: the next stage of an in-flight issue yields its slot to the issue waiting longest', async () => {
  const t = setup({ extraConfig: { maxConcurrent: 1 } });
  t.cli('start', 'ENG-1');
  await waitFor(() => (t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'ENG-1 pr-open');
  // ENG-1's last on-exit may still be writing the lifecycle: wait until it settles, or the
  // edit below is overwritten.
  let last = '';
  let stable = 0;
  await waitFor(() => {
    const now = readFileSync(join(t.state, 'lifecycle.json'), 'utf8');
    stable = now === last && !readdirSync(join(t.state, 'active')).some((f) => f.endsWith('.json')) ? stable + 1 : 0;
    last = now;
    return stable >= 5 ? true : null; // unchanged for ~1s
  }, 30_000, 'ENG-1 settled');
  // Two more issues of the same project: ENG-2 waits for a slot since long ago, ENG-3 starts now.
  const file = join(t.state, 'lifecycle.json');
  const all = JSON.parse(readFileSync(file, 'utf8'));
  const base = all['ENG-1'];
  const fresh = (id, extra) => {
    const { worktreePath, repoTop, workdirAbs, workdirRel, branch, prUrl, qa, qaLast, history, session, ...rest } = base;
    return { ...rest, title: `Demo ${id}`, url: `https://linear.app/x/issue/${id}`, fixRound: 0, qaRound: 0, prUrl: null, history: [], ...extra };
  };
  all['ENG-1'].state = 'merged';
  all['ENG-2'] = fresh('ENG-2', { state: 'coding', awaitingSlot: true, awaitingSince: '2026-01-01T00:00:00Z' });
  all['ENG-3'] = fresh('ENG-3', { state: 'coding' });
  writeFileSync(file, JSON.stringify(all, null, 2));
  t.cli('start', 'ENG-3'); // a manual start takes the free slot; its next stage yields
  const events = await waitFor(() => {
    const e = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
    // The yield is logged first, ENG-2's launch right after: wait for both.
    return /"id":"ENG-3".*reviewing waits: its slot goes to ENG-2 \(coding\)/.test(e) && /"id":"ENG-2","type":"launch","msg":"coding session started/.test(e) ? e : null;
  }, 60_000, 'ENG-3 yields to ENG-2, which starts');
  assert.match(events, /"id":"ENG-2","type":"launch","msg":"coding session started/);
  // ENG-2 / ENG-3 keep running their stages in the background: a leftover temp dir is fine.
  try { removeRoot(t.root); } catch { /* still being written */ }
});

test('unfinished work: triage resumes the existing branch instead of starting over', async () => {
  const t = setup({ triage: 'resume', resume: true });
  // A teammate's half-done branch on origin, still checked out in the developer's own clone.
  sh(t.demo, 'git', ['checkout', '-q', '-b', 'feature/existing-work']);
  writeFileSync(join(t.demo, 'api', 'half-done.js'), 'export const wip = true;\n');
  sh(t.demo, 'git', ['add', '.']);
  sh(t.demo, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'wip']);
  sh(t.demo, 'git', ['push', '-q', 'origin', 'feature/existing-work']);

  t.cli('start');
  const lc = await waitFor(() => {
    const cur = t.lifecycle();
    return cur.state === 'pr-open' && cur.qa?.verdict === 'PASS' ? cur : null;
  }, 60_000, 'pr-open with QA PASS');

  assert.deepEqual(lc.history.slice(0, 3).map((h) => h.state), ['triaging', 'reviewing', 'opening-pr'], 'continues at review: no coding from scratch');
  assert.deepEqual(lc.resumedFrom, { stage: 'review', branch: 'feature/existing-work', linearState: 'Todo' });
  // Checked out in the dev clone → worked on through an alias that pushes to the real branch.
  assert.equal(lc.branch, 'issue-miner/feature/existing-work');
  assert.equal(lc.pushBranch, 'feature/existing-work');
  assert.ok(existsSync(join(lc.workdirAbs, 'half-done.js')), 'the existing work is in the worktree');
  assert.equal(sh(t.demo, 'git', ['branch', '--show-current']), 'feature/existing-work', 'developer checkout untouched');
  const review = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8').split('=====').find((x) => x.includes('STAGE: REVIEW'));
  assert.match(review, /push with `git push origin HEAD:feature\/existing-work`/);
  const prompt = review;
  assert.match(prompt, /already holds work started earlier/);
  removeRoot(t.root);
});

// A PR head the job can check out: feature/eng-1 with one commit on top of main.
function pushPrBranch(t) {
  sh(t.demo, 'git', ['checkout', '-q', '-b', 'feature/eng-1']);
  writeFileSync(join(t.demo, 'api', 'cart.js'), 'export const cart = [];\n');
  sh(t.demo, 'git', ['add', '.']);
  sh(t.demo, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'cart']);
  const head = sh(t.demo, 'git', ['rev-parse', 'HEAD']);
  sh(t.demo, 'git', ['push', '-q', 'origin', 'feature/eng-1']);
  sh(t.demo, 'git', ['checkout', '-q', 'main']);
  return head;
}

test('review job: reviews any PR on a detached worktree, --wait prints the verdict, --reply-to sends it back', () => {
  const t = setup();
  const head = pushPrBranch(t);

  const res = t.cliRaw('review', 'acme/demo#1', '--wait', '--reply-to', 'author-session');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /review of acme\/demo#1 .*: CHANGES NEEDED \(blocking\) — null deref on empty cart/);
  assert.match(res.stdout, /- api\/index\.js:1 — crashes on empty cart → guard it/);

  const [job] = t.jobs();
  assert.equal(job.state, 'done');
  assert.equal(job.pr.linearId, 'ENG-1');
  assert.equal(readFileSync(join(t.root, 'job-review-head'), 'utf8').trim(), head, 'reviewed the PR head, not main');
  assert.equal(existsSync(job.worktree.worktreePath), false, 'worktree removed after the review');
  assert.equal(sh(t.demo, 'git', ['branch', '--show-current']), 'main', 'developer checkout untouched');
  assert.equal(existsSync(join(t.state, 'lifecycle.json')), false, 'no Linear lifecycle entry created');

  const prompt = readFileSync(join(t.root, 'last-prompt.txt'), 'utf8');
  assert.match(prompt, /Do NOT post anything on GitHub/);

  // Read-only feed: replays the job's events, filtered by id prefix, and never launches anything.
  const feed = spawnSync('node', [BIN, 'logs', '--id', 'job-review', '--status-every', '0'], { cwd: PKG, env: t.env, encoding: 'utf8', timeout: 2500 });
  assert.match(feed.stdout, /review demo#1 .*session started/);
  assert.match(feed.stdout, /review demo#1 .*CHANGES NEEDED/);
  assert.match(feed.stdout, /streaming job-review — read-only/);
  assert.equal(existsSync(join(t.state, 'lifecycle.json')), false, 'feed launched nothing');
  return waitFor(() => existsSync(t.replies) && readFileSync(t.replies, 'utf8'), 10_000, 'reply sent').then((reply) => {
    assert.match(reply, /Recipient session: author-session/);
    assert.match(reply, /\[issue-miner\] review of acme\/demo#1/);
    assert.match(reply, /--allowedTools\nSendMessage,ListAgents,ToolSearch/);
  });
});

test('a crashing job session fails the job (exit 1) without touching anything else', () => {
  const t = setup({ crashOn: 'STAGE: JOB REVIEW' });
  const res = t.cliRaw('review', 'demo#1', '--wait');
  assert.equal(res.status, 1);
  assert.match(res.stdout, /review of acme\/demo#1 FAILED: the reviewing session exited with code 1/);
});

test('qa job: briefing then the QA command, verdict reported; no Linear issue involved', async () => {
  const t = setup();
  const res = t.cliRaw('qa', 'https://github.com/acme/demo/pull/1', '--wait', '--note', 'the cart');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /E2E QA of acme\/demo#1 .*: FAIL/);
  assert.match(res.stdout, /scenario 1: FAIL/);
  assert.equal(readFileSync(t.runs, 'utf8').trim(), 'pr=https://github.com/acme/demo/pull/1 issue=ENG-1 branch=feature/eng-1 budget=1 -- verify the cart');
  assert.match(readFileSync(join(t.root, 'last-prompt.txt'), 'utf8'), /Requester's note on what to test: the cart/);
  const [job] = t.jobs();
  assert.equal(job.kind, 'qa');
  assert.equal(job.result.verdict, 'FAIL');
  assert.match(t.cli('jobs'), /job-qa-demo-1-.* FAIL/);
  removeRoot(t.root);
});

test('only the current session advances the issue: old or moved-on sessions exiting are ignored', async () => {
  const t = setup();
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? t.lifecycle() : null), 60_000, 'pr-open');
  // The last session was the final review; every launch got its own run token.
  assert.equal(lc.session.stage, 'final-reviewing');
  assert.match(lc.session.run, /^[0-9a-f]{8}$/);
  const events = () => readFileSync(join(t.state, 'events.jsonl'), 'utf8');

  // An older session (another token, or none at all) exits: nothing moves.
  t.cli('on-exit', 'ENG-1', '--rc', '0', '--run', 'deadbeef');
  t.cli('on-exit', 'ENG-1', '--rc', '0');
  // The current token, but the issue moved on (pr-open) since that session started.
  t.cli('on-exit', 'ENG-1', '--rc', '0', '--run', lc.session.run);
  assert.equal(t.lifecycle().state, 'pr-open');
  assert.deepEqual(t.lifecycle().history, lc.history, 'no transition');
  assert.match(events(), /an old session \(run deadbeef\) exited; the current one is the final-reviewing run/);
  assert.match(events(), /an old session \(launched before run tokens\) exited/);
  assert.match(events(), /the final-reviewing session exited, but the issue moved to pr-open while it ran — exit \(rc=0\) ignored/);
  assert.equal(readFileSync(t.runs, 'utf8').trim().split('\n').length, 2, 'no extra QA run');
  removeRoot(t.root);
});

test('usage gate: near the 5h limit, the next stage waits instead of starting', async () => {
  const t = setup();
  const cache = join(t.root, 'statusbar');
  mkdirSync(cache, { recursive: true });
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(join(cache, 'q.json'), JSON.stringify({ ts: Date.now() / 1000, rate_limits: { five_hour: { used_percentage: 93, resets_at: resetsAt }, seven_day: { used_percentage: 40, resets_at: resetsAt + 86400 } } }));
  const env = { ...t.env, ISSUE_MINER_STATUSBAR_CACHE: cache };
  // A manual start still runs (not from a terminal: no prompt); what follows waits.
  const res = spawnSync('node', [BIN, 'start'], { cwd: PKG, env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const lc = await waitFor(() => (t.lifecycle().state === 'reviewing' && t.lifecycle().awaitingSlot ? t.lifecycle() : null), 30_000, 'reviewing on hold');
  assert.deepEqual(t.stagesSeen(), ['STAGE: CODING'], 'only the manually started stage ran');
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /reviewing held: Claude usage 5h window at 93% \(limit 90%\) until/);
  assert.match(spawnSync('node', [BIN, 'status'], { cwd: PKG, env, encoding: 'utf8' }).stdout, /⏸ new sessions on hold: 5h window at 93%/);
  assert.equal(lc.state, 'reviewing');
  removeRoot(t.root);
});

test('after a fix round the review is a narrow follow-up: previous findings + fix commits only', async () => {
  const t = setup({ extraEnv: { FAKE_REVIEW_FINDING: '1' } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? t.lifecycle() : null), 60_000, 'pr-open');
  assert.deepEqual(t.stagesSeen().slice(0, 4), ['STAGE: CODING', 'STAGE: REVIEW  (round 0)', 'STAGE: FIX  (round 0)', 'STAGE: REVIEW  (round 1, follow-up)']);
  const prompts = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8').split('=====\n');
  const followUp = prompts.find((p) => p.includes('(round 1, follow-up)'));
  assert.match(followUp, /- \[blocking\] api\/index\.js:1 — crashes on an empty cart → guard it/);
  assert.match(followUp, /git -C \S+ diff [0-9a-f]{40}\.\.HEAD/);
  assert.doesNotMatch(followUp, /Run the \/code-review skill/);
  assert.match(prompts.find((p) => p.includes('STAGE: REVIEW  (round 0)')), /Run the \/code-review skill at high effort/);
  const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
  assert.match(events, /reviewing \(re-reviewing\) session started/);
  removeRoot(t.root);
});

test('a session stopped by the Claude plan limit waits for the reset instead of needing you', async () => {
  const t = setup({ extraEnv: { FAKE_AGENT_LIMIT_ON: 'STAGE: REVIEW' } });
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'reviewing' && t.lifecycle().awaitingSlot ? t.lifecycle() : null), 30_000, 'reviewing awaiting the reset');
  assert.equal(lc.attention ?? null, null, 'not "needs you"');
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /the reviewing session stopped on the Claude plan limit \(5-hour limit · resets 12:20pm \(Europe\/Rome\)\) — the stage starts again after the reset/);
  removeRoot(t.root);
});

test('the PR is opened as a draft and marked ready only once QA passes', async () => {
  const t = setup({ extraEnv: { FAKE_QA_VERDICT: 'PASS' } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? true : null), 60_000, 'pr-open PASS');
  const openPr = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8').split('=====\n').find((p) => p.includes('STAGE: OPEN PR'));
  assert.match(openPr, /Required: open it as a DRAFT \(`gh pr create --draft …`\)/);
  assert.equal(readFileSync(join(t.root, 'gh-ready'), 'utf8').trim(), 'pr ready https://github.com/acme/demo/pull/1');
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /PR marked ready for review \(E2E QA passed\)/);
  removeRoot(t.root);
});

test('a QA that does not pass leaves the PR a draft', async () => {
  const t = setup({ extraEnv: { FAKE_QA_VERDICT: 'BLOCKED' } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'BLOCKED' ? true : null), 60_000, 'pr-open BLOCKED');
  assert.equal(existsSync(join(t.root, 'gh-ready')), false, 'never marked ready');
  removeRoot(t.root);
});

test('with QA off the PR is not opened as a draft', async () => {
  const t = setup({ qa: { enabled: false } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'pr-open');
  const openPr = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8').split('=====\n').find((p) => p.includes('STAGE: OPEN PR'));
  assert.doesNotMatch(openPr, /DRAFT/);
  removeRoot(t.root);
});

test('re-triage resuming the issue\'s own branch that was never pushed carries on in its worktree', async () => {
  const t = setup({ triage: 'resume', extraEnv: { FAKE_TRIAGE_BRANCH: 'feature/eng-1' } });
  t.cli('start');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' ? t.lifecycle() : null), 60_000, 'pr-open');
  assert.deepEqual(lc.history.slice(0, 2).map((h) => h.state), ['triaging', 'reviewing'], 'resumed at review, not on hold');
  assert.equal(lc.branch, 'feature/eng-1');
  assert.equal(lc.pushBranch ?? null, null);
  assert.doesNotMatch(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /cannot resume/);
  removeRoot(t.root);
});

test('QA is not run again on a PR head it already gave a verdict for, unless forced', async () => {
  const t = setup({ extraEnv: { FAKE_QA_VERDICT: 'PARTIAL' } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PARTIAL' ? true : null), 60_000, 'pr-open after QA');
  const runs = () => readFileSync(t.runs, 'utf8').trim().split('\n').length;
  assert.equal(runs(), 1);
  assert.equal(t.lifecycle().qaTested.verdict, 'PARTIAL');
  assert.equal(t.lifecycle().qaTested.head, t.lifecycle().qaHead);

  // Nothing pushed: back to pr-open with the same verdict, no briefing session, no run.
  t.cli('advance', 'ENG-1', 'qa-briefing');
  const out = t.cli('start', 'ENG-1');
  assert.match(out, /QA not run again: [0-9a-f]{7} already got PARTIAL .* nothing was pushed since/);
  assert.equal(t.lifecycle().state, 'pr-open');
  assert.equal(t.lifecycle().qa.verdict, 'PARTIAL');
  assert.equal(runs(), 1);

  // --force tests it again.
  t.cli('advance', 'ENG-1', 'qa-briefing');
  t.cli('start', 'ENG-1', '--force');
  await waitFor(() => (runs() === 2 && t.lifecycle().state === 'pr-open' ? true : null), 60_000, 'forced QA run');
  removeRoot(t.root);
});

test('QA waits for the PR\'s CI: red CI goes back to a fix round with the failed checks as the finding, then QA runs on green', async () => {
  const t = setup();
  writeFileSync(join(t.root, 'ci'), 'fail-until-fix');
  t.cli('start');
  const lc = await waitFor(() => {
    const cur = t.lifecycle();
    return cur.state === 'pr-open' && cur.qa?.verdict === 'PASS' ? cur : null;
  }, 60_000, 'pr-open with QA PASS', () => stateDump(t.state));
  const states = lc.history.map((h) => h.state);
  const firstQa = states.indexOf('qa-briefing');
  assert.equal(states[firstQa + 1], 'fixing', 'red CI at the QA briefing → fixing');
  assert.ok(states.indexOf('qa-running') > firstQa + 1, 'QA ran after the CI fix');
  assert.equal(lc.ciFixRound ?? null, null, 'reset once CI is green');
  const prompts = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8');
  assert.match(prompts, /STAGE: FIX/);
  const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
  assert.match(events, /CI fails on [0-9a-f]{7}: ci \/ test → CI fix round 1 before QA/);
  // The follow-up review after the fix checks the CI finding (its "previous findings").
  assert.match(prompts, /Previous findings:\n- \[blocking\] \? — The PR's CI fails on its head [0-9a-f]{7}: ci \/ test \(https:\/\/github\.com\/acme\/demo\/actions\/runs\/42\/job\/7\)/);
  assert.match(prompts, /gh run view 42 -R acme\/demo --log-failed/);
  removeRoot(t.root);
});

test('QA waits while the PR\'s CI runs, and starts once it is green', async () => {
  const t = setup();
  writeFileSync(join(t.root, 'ci'), 'pending');
  t.cli('start');
  await waitFor(() => (/QA waits for the PR's CI: CI still running/.test(readFileSync(join(t.state, 'events.jsonl'), 'utf8')) ? true : null), 60_000, 'QA waiting on CI', () => stateDump(t.state));
  const lc = t.lifecycle();
  assert.equal(lc.state, 'qa-briefing');
  assert.equal(lc.awaitingSlot, true, 'waits; watch retries');
  assert.ok(!existsSync(t.runs) || !readFileSync(t.runs, 'utf8').trim(), 'no QA run yet');
  writeFileSync(join(t.root, 'ci'), 'pass');
  t.cli('start', 'ENG-1');
  await waitFor(() => (t.lifecycle().qa?.verdict ? true : null), 60_000, 'QA ran', () => stateDump(t.state));
  removeRoot(t.root);
});

test('QA briefing "blocked": a precondition the test env lacks stops QA before any env or run', async () => {
  const t = setup({ extraEnv: { FAKE_QA_BRIEF: JSON.stringify({ mode: 'blocked', reason: 'the refusal email needs its template env var', needs: ['NOTIFY_TEMPLATE=… in api/deploy/qa.env'] }) } });
  t.cli('start', 'ENG-1');
  const lc = await waitFor(() => {
    const cur = t.lifecycle();
    return cur.state === 'pr-open' && cur.qa?.verdict === 'BLOCKED' ? cur : null;
  }, 60_000, 'pr-open with QA BLOCKED', () => stateDump(t.state));
  assert.equal(lc.qa.beforeRun, true);
  assert.match(lc.attention, /E2E QA blocked before any env was created: the refusal email needs its template env var \(needs: NOTIFY_TEMPLATE=… in api\/deploy\/qa\.env\)/);
  assert.ok(!existsSync(join(t.root, 'qa-runs')), 'no QA run');
  assert.ok(!lc.history.some((h) => ['qa-provisioning', 'qa-running'].includes(h.state)));
  assert.ok(!existsSync(join(t.root, 'gh-ready')), 'the PR stays a draft');
  removeRoot(t.root);
});

test('coding that changes nothing goes on hold (no review, no PR); back to coding makes its removed worktree again', async () => {
  const t = setup({ triage: 'implement', extraEnv: { FAKE_CODING_NOTHING: '1' } });
  t.cli('start');
  const held = await waitFor(() => {
    const cur = t.lifecycle();
    return cur.state === 'on-hold' && !existsSync(join(t.state, 'active', 'ENG-1.json')) ? cur : null;
  }, 60_000, 'on-hold');
  assert.deepEqual(held.history.map((h) => h.state).slice(0, 3), ['triaging', 'coding', 'on-hold']);
  assert.match(held.attention, /coding changed nothing .*The agent said: Blocked: the config this needs is not ported yet/);
  assert.ok(!t.stagesSeen().some((s) => /REVIEW|OPENING/.test(s)), 'no review or PR session');
  // On hold, cleanup removes the worktree but the entry keeps its paths (as before a rename).
  await waitFor(() => (existsSync(held.worktreePath) ? null : true), 10_000, 'worktree removed');
  assert.ok(t.lifecycle().workdirRel, 'the entry still names the worktree');

  // Back to coding, now with a change: the worktree is made again, not the project checkout used.
  t.env.FAKE_CODING_NOTHING = '';
  t.cli('advance', 'ENG-1', 'coding');
  t.cli('start', 'ENG-1');
  await waitFor(() => (t.lifecycle().history.some((h, i) => i > 2 && h.state === 'reviewing') ? true : null), 60_000, 'reviewing after the retry');
  assert.ok(existsSync(held.worktreePath), 'worktree made again');
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /worktree missing \(.*\) — making it again/);
  const projectLog = spawnSync('git', ['-C', t.demo, 'log', '--oneline', 'main'], { encoding: 'utf8' }).stdout;
  assert.doesNotMatch(projectLog, /the change/, 'nothing committed on the project checkout');
  try { removeRoot(t.root); } catch { /* sessions may still write */ }
});
