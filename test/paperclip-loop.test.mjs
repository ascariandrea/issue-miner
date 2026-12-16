// Paperclip loop mode: one task per issue; Paperclip runs code → review → changes… until approved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const state = mkdtempSync(join(tmpdir(), 'pc-loop-state-'));
process.env.ISSUE_MINER_STATE_DIR = state;
process.env.ISSUE_MINER_PAPERCLIP_API_KEY = 'test-key';
const pc = await import('../dist/lib/paperclip.js');

const sh = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'pc-loop-repo-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  spawnSync('git', ['init', '-q', '--bare', origin]);
  spawnSync('git', ['init', '-q', '-b', 'feature/eng-1', work]);
  sh(work, 'config', 'user.email', 't@t');
  sh(work, 'config', 'user.name', 't');
  writeFileSync(join(work, 'a.txt'), 'a\n');
  sh(work, 'add', '.');
  sh(work, 'commit', '-qm', 'a');
  sh(work, 'remote', 'add', 'origin', origin);
  return { work, origin };
}

/**
 * A fake Paperclip API: tasks by id; GET of a task plays `script` (one state per poll) once a
 * round started. Records every request.
 */
function fakePaperclip(script) {
  const calls = [];
  const tasks = {};
  let n = 0;
  let step = 0;
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    const path = new URL(url).pathname.replace(/^\/api/, '');
    const json = body ? JSON.parse(body) : undefined;
    calls.push({ method, path, body: json });
    const reply = (obj, status = 200) => ({ ok: status < 300, status, text: async () => (obj === undefined ? '' : JSON.stringify(obj)) });
    let m;
    if (method === 'POST' && /\/companies\/[^/]+\/issues$/.test(path)) {
      n += 1;
      tasks[`t${n}`] = { id: `t${n}`, identifier: `WER-${n}`, status: 'backlog', ...json };
      return reply(tasks[`t${n}`]);
    }
    if ((m = /^\/issues\/([^/]+)$/.exec(path))) {
      const t = tasks[m[1]];
      if (method === 'PATCH') {
        Object.assign(t, json);
        if (json.status === 'todo') step = 0;
        return reply(t);
      }
      if (t.status !== 'backlog' && t.assigneeAgentId && script.length) {
        const s = script[Math.min(step, script.length - 1)];
        step += 1;
        Object.assign(t, s);
      }
      return reply(t);
    }
    if (/\/companies\/[^/]+\/skills$/.test(path)) return method === 'GET' ? reply([]) : reply({ id: 'sk1', key: 'local/issue-miner-task', ...json });
    if (/\/companies\/[^/]+\/skills\/sk1$/.test(path)) return reply({ id: 'sk1', currentVersionId: 'v1' });
    if (/\/documents\//.test(path)) return method === 'GET' ? reply(null, 404) : reply({});
    if (/\/watchdog$/.test(path)) return reply({});
    if (/\/runs$/.test(path)) return reply([]);
    return reply({});
  };
  return { calls, tasks };
}

const cfg = {
  paperclip: { url: 'https://pc.test', companyId: 'co', pollSec: 0, timeoutMin: 5, skill: true, loop: { reviewer: 'pcStaff', maxRounds: 2 } },
  agents: { pcStaff: { agentId: 'staff-id' } },
};
const profile = { name: 'pcFse', backend: 'paperclip', agentId: 'fse-id', projectId: 'proj' };
const quiet = { log: () => {}, writeLog: () => {}, sleep: async () => {} };

test('loopSettings / loopPolicy: reviewer from a profile name; a review stage only (you review the PR)', () => {
  const loop = pc.loopSettings(cfg);
  assert.equal(loop.reviewerAgentId, 'staff-id');
  assert.deepEqual(pc.loopPolicy(loop).stages.map((s) => s.type), ['review']);
  assert.equal(pc.loopSettings({ paperclip: {} }), null, 'no loop: one task per stage');
  assert.equal(pc.issueTaskTitle('ENG-1', 'x\nLinear issue ENG-1: Add a cart\n'), 'ENG-1 · Add a cart');
});

test('a coding round: one task with the review policy, both roles in its description; approved → reviewed head saved', async () => {
  const { work } = repo();
  const head = sh(work, 'rev-parse', 'HEAD');
  const fake = fakePaperclip([
    { status: 'todo' },
    { status: 'in_review', executionState: { status: 'pending', currentStageType: 'review' } },
    { status: 'in_progress', executionState: { status: 'changes_requested', currentStageType: 'review', changesRequestedCount: 1 } },
    { status: 'done', executionState: { status: 'completed', changesRequestedCount: 1 } },
  ]);
  const rec = await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-1: Add a cart\ncode it', reviewPrompt: 'review it', identifier: 'ENG-1', run: 'r1', stage: 'coding' });
  assert.equal(rec.loop, true);
  const task = fake.tasks.t1;
  assert.equal(task.title, 'ENG-1 · Add a cart');
  assert.deepEqual(task.executionPolicy.stages.map((s) => s.type), ['review']);
  assert.equal(task.assigneeAgentId, 'fse-id');
  // The shared rules live in the issue-miner-task skill, attached to both agents; the description is short.
  assert.match(task.description, /^issue-miner · ENG-1 · round "coding" · branch `feature\/eng-1`\. Follow your `issue-miner-task` skill/);
  assert.match(task.description, /## Executor: this round's work\n\n[\s\S]*code it[\s\S]*## Reviewer: how to review this round\n\n- Never reassign the task to a person during review\.[^\n]*\n\nreview it/);
  assert.doesNotMatch(task.description, /Setup, before anything else|Never open, mark ready/);
  const skillPost = fake.calls.find((c) => c.method === 'POST' && /\/skills$/.test(c.path));
  assert.match(skillPost.body.markdown, /Never open, mark ready, merge, close or comment on a pull request/);
  assert.match(skillPost.body.markdown, /already done when you wake, do nothing/);
  const synced = fake.calls.filter((c) => /\/skills\/sync$/.test(c.path)).map((c) => c.path.split('/')[2]).sort();
  assert.deepEqual(synced, ['fse-id', 'staff-id']);
  // Policy set before the assignment (assigning wakes the executor).
  const patches = fake.calls.filter((c) => c.method === 'PATCH');
  assert.ok('executionPolicy' in patches[0].body && !('assigneeAgentId' in patches[0].body));

  // The working dir's HEAD moves off the pushed head (a local commit, as a workspace restore
  // onto another branch would): the approval still names origin's head, the one reviewed.
  writeFileSync(join(work, 'local-only.txt'), 'x');
  sh(work, 'add', '.'); sh(work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'local only');
  assert.notEqual(sh(work, 'rev-parse', 'HEAD'), head);
  const rc = await pc.waitPaperclipStage({ cfg, identifier: 'ENG-1', run: 'r1', ...quiet });
  assert.equal(rc, 0);
  const saved = pc.readIssueTask('ENG-1');
  assert.deepEqual([saved.taskId, saved.reviewedHead, saved.rounds], ['t1', head, 1]);
  sh(work, 'reset', '-q', '--hard', head);

  // The next round (e.g. a QA fix) reopens the same task and goes through review again.
  task.status = 'done';
  const rec2 = await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-1: Add a cart\nfix QA', reviewPrompt: 'review it', identifier: 'ENG-1', run: 'r2', stage: 'qa-fixing' });
  assert.equal(rec2.taskId, 't1', 'same task');
  assert.equal(fake.calls.filter((c) => c.method === 'POST' && /\/issues$/.test(c.path)).length, 1, 'no second task');
  assert.deepEqual(task.executionPolicy.stages.map((s) => s.type), ['review']);
  const reopen = fake.calls.filter((c) => c.method === 'PATCH' && c.body.assigneeAgentId).at(-1).body;
  assert.equal(reopen.reopen, true);
  assert.match(reopen.comment, /issue-miner round 2: qa-fixing \(then the review stage\)/);
});

test('a review loop past maxRounds is stopped: policy off, task blocked, rc 1', async () => {
  const { work } = repo();
  const fake = fakePaperclip([
    { status: 'in_progress', executionState: { status: 'changes_requested', currentStageType: 'review', changesRequestedCount: 3 } },
  ]);
  await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-2: x\ncode', reviewPrompt: 'review', identifier: 'ENG-2', run: 'r1', stage: 'coding' });
  const rc = await pc.waitPaperclipStage({ cfg, identifier: 'ENG-2', run: 'r1', ...quiet });
  assert.equal(rc, 1);
  const t = fake.tasks.t1;
  assert.equal(t.executionPolicy, null);
  assert.equal(t.status, 'blocked');
  assert.equal(pc.readIssueTask('ENG-2').reviewedHead, null, 'not approved');
});

test('no progress for watchdog.afterMin: the watchdog is attached, and removed once work moves', async () => {
  const { work } = repo();
  const fake = fakePaperclip([
    { status: 'in_progress' }, { status: 'in_progress' }, { status: 'in_progress' },
    { status: 'in_review', executionState: { status: 'pending', currentStageType: 'review' } },
    { status: 'done', executionState: { status: 'completed' } },
  ]);
  const wcfg = { ...cfg, agents: { ...cfg.agents, pcQa: { agentId: 'qa-id' } }, paperclip: { ...cfg.paperclip, loop: { ...cfg.paperclip.loop, watchdog: { agent: 'pcQa', afterMin: 0 } } } };
  await pc.startPaperclipStage({ cfg: wcfg, profile, cwd: work, prompt: 'Linear issue ENG-3: x\ncode', reviewPrompt: 'review', identifier: 'ENG-3', run: 'r1', stage: 'coding' });
  const now = Date.now;
  let t = now();
  Date.now = () => (t += 1000);
  try {
    assert.equal(await pc.waitPaperclipStage({ cfg: wcfg, identifier: 'ENG-3', run: 'r1', ...quiet }), 0);
  } finally { Date.now = now; }
  const wd = fake.calls.filter((c) => /\/watchdog$/.test(c.path)).map((c) => c.method);
  assert.deepEqual(wd.slice(0, 2), ['PUT', 'DELETE']);
  assert.equal(fake.calls.find((c) => c.method === 'PUT' && /\/watchdog$/.test(c.path)).body.agentId, 'qa-id');
});

test('a review-kind stage on Paperclip in loop mode is a plain round on the same task (no policy)', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  await pc.startPaperclipStage({ cfg, profile: { ...profile, agentId: 'staff-id' }, cwd: work, prompt: 'Linear issue ENG-4: x\nfinal review', reviewPrompt: null, identifier: 'ENG-4', run: 'r1', stage: 'final-reviewing' });
  assert.equal(fake.tasks.t1.executionPolicy, null);
  assert.doesNotMatch(fake.tasks.t1.description, /If you are the reviewer/);
  assert.equal(await pc.waitPaperclipStage({ cfg, identifier: 'ENG-4', run: 'r1', ...quiet }), 0);
  assert.equal(pc.readIssueTask('ENG-4').reviewedHead, null, 'a plain round reviews nothing for the loop');
});

test('a hand-off with no run for the new participant: issue-miner wakes it once', async () => {
  const { work } = repo();
  const review = { status: 'in_review', assigneeAgentId: 'staff-id', executionState: { status: 'pending', currentStageType: 'review', currentParticipant: { type: 'agent', agentId: 'staff-id' } } };
  const fake = fakePaperclip([review, review, review, review, { status: 'done', executionState: { status: 'completed' } }]);
  const wcfg = { ...cfg, paperclip: { ...cfg.paperclip, loop: { ...cfg.paperclip.loop, wakeAfterMin: 0 } } };
  await pc.startPaperclipStage({ cfg: wcfg, profile, cwd: work, prompt: 'Linear issue ENG-5: x\ncode', reviewPrompt: 'review', identifier: 'ENG-5', run: 'r1', stage: 'coding' });
  const now = Date.now;
  let t = now();
  Date.now = () => (t += 1000);
  try {
    assert.equal(await pc.waitPaperclipStage({ cfg: wcfg, identifier: 'ENG-5', run: 'r1', ...quiet }), 0);
  } finally { Date.now = now; }
  const wakes = fake.calls.filter((c) => c.method === 'POST' && /\/agents\/staff-id\/wakeup$/.test(c.path));
  assert.equal(wakes.length, 1, 'one wake per hand-off');
  assert.equal(wakes[0].body.payload.issueId, 't1');
});

test('a branch origin already has is not pushed again (a red pre-push hook cannot block a fix round)', async () => {
  const { work } = repo();
  sh(work, 'push', '-q', '-u', 'origin', 'feature/eng-1');
  writeFileSync(join(work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "typecheck failed" >&2\nexit 1\n', { mode: 0o755 });
  fakePaperclip([{ status: 'done' }]);
  const rec = await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-6: x\nfix', reviewPrompt: 'review', identifier: 'ENG-6', run: 'r1', stage: 'fixing' });
  assert.equal(rec.taskRef, 'WER-1');
});

test('a document the task already has is updated with its latest revision id', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if ((opts.method ?? 'GET') === 'GET' && /\/documents\//.test(url)) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ key: 'k', body: 'old', latestRevisionId: 'rev-2' }) };
    }
    return inner(url, opts);
  };
  const review = join(state, 'reviews', 'ENG-7.json');
  mkdirSync(join(state, 'reviews'), { recursive: true });
  writeFileSync(review, '{"round":1}');
  await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: `Linear issue ENG-7: x\nfix what ${review} lists`, reviewPrompt: 'review', identifier: 'ENG-7', run: 'r1', stage: 'fixing' });
  const put = fake.calls.find((c) => c.method === 'PUT' && /\/documents\//.test(c.path));
  assert.equal(put.body.baseRevisionId, 'rev-2');
  assert.equal(put.body.body, '{"round":1}');
});

test('paperclip.skill unset (the default): the shared rules stay inline in the description', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  const { skill, ...rest } = cfg.paperclip;
  const icfg = { ...cfg, paperclip: rest };
  await pc.startPaperclipStage({ cfg: icfg, profile, cwd: work, prompt: 'Linear issue ENG-8: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-8', run: 'r1', stage: 'coding' });
  assert.match(fake.tasks.t1.description, /## If you are the executor[\s\S]*Never open, mark ready[\s\S]*code it[\s\S]*## If you are the reviewer[\s\S]*review it/);
  assert.ok(!fake.calls.some((c) => /\/skills/.test(c.path)));
});

test('task text never names the local worktree, in any spelling: the agent checks out the branch itself', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  const icfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  const prompt = [
    'Linear issue ENG-9: x',
    'WORKDIR: ../issue-miner/state/worktrees/ENG-9/my — a dedicated git worktree, already on branch `feature/eng-9`.',
    `Diff: \`git -C ${work} diff origin/main...HEAD\` or \`git -C /home/u/im/state/worktrees/ENG-9/my log\`.`,
  ].join('\n');
  await pc.startPaperclipStage({ cfg: icfg, profile, cwd: work, prompt, reviewPrompt: 'review ../issue-miner/state/worktrees/ENG-9/my', identifier: 'ENG-9', run: 'r1', stage: 'coding' });
  const d = fake.tasks.t1.description;
  assert.doesNotMatch(d, /state\/worktrees|issue-miner\/state/);
  assert.ok(!d.includes(work));
  assert.match(d, /WORKDIR: <repo checkout> — a dedicated git worktree/);
  assert.match(d, /git -C <repo checkout> log/);
  assert.match(d, /`git fetch origin feature\/eng-1`\. If you are on the repo's default branch \(a shared checkout\): `git checkout -B feature\/eng-1 origin\/feature\/eng-1`\. Otherwise Paperclip gave you a branch of your own: stay on it \(switching it fails the run\) and `git reset --hard origin\/feature\/eng-1`/);
  assert.match(d, /git push origin HEAD:feature\/eng-1/);
});

test('an agent without the skill ("Unknown skill"): later tasks inline the rules, until the skill changes', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'blocked' }]);
  const base = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname.replace(/^\/api/, '');
    const reply = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
    if (/\/issues\/[^/]+\/runs$/.test(path)) return reply([{ id: 'run1', createdAt: new Date(Date.now() + 1000).toISOString() }]);
    if (/\/heartbeat-runs\/run1\/log/.test(path)) {
      const rec = { stream: 'stdout', chunk: '{"type":"user","tool_use_result":"Error: Unknown skill: company/co/issue-miner-task"}\n' };
      return reply({ content: `${JSON.stringify(rec)}\n` });
    }
    return base(url, opts);
  };
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, loop: undefined } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-10: x\ncode it', identifier: 'ENG-10', run: 'r1', stage: 'coding' });
  assert.match(fake.tasks.t1.description, /Follow your `issue-miner-task` skill[^\n]*If you do not have that skill, mark this task blocked/);
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-10', run: 'r1', ...quiet });
  assert.equal(rc, 1);
  assert.ok(JSON.parse(readFileSync(join(state, 'paperclip', 'skill.json'), 'utf8')).unavailable);
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-11: x\ncode it', identifier: 'ENG-11', run: 'r1', stage: 'coding' });
  const d = fake.tasks.t2.description;
  assert.doesNotMatch(d, /Follow your `issue-miner-task` skill/);
  assert.match(d, /Setup, before anything else/);
  // A new skill text (e.g. other setup commands) tries the skill again.
  await pc.startPaperclipStage({ cfg: { ...scfg, paperclip: { ...scfg.paperclip, setup: ['make env'] } }, profile, cwd: work, prompt: 'Linear issue ENG-12: x\ncode it', identifier: 'ENG-12', run: 'r1', stage: 'coding' });
  assert.match(fake.tasks.t3.description, /Follow your `issue-miner-task` skill/);
  globalThis.fetch = base;
});

/** Wrap the fake API: `extra(path, method)` answers a request (an object) or passes it on (undefined). */
function withRoutes(extra) {
  const base = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname.replace(/^\/api/, '');
    const out = extra(path, opts.method ?? 'GET', opts.body ? JSON.parse(opts.body) : undefined);
    return out === undefined ? base(url, opts) : { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  return () => { globalThis.fetch = base; };
}

test('a task Paperclip itself blocked (runs that cannot start) is put back to todo and retried, not given up', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'blocked' }]);
  const later = () => new Date(Date.now() + 1000).toISOString();
  let retried = false;
  const restore = withRoutes((path, method, body) => {
    // The retry (back to todo) works: the agent then finishes.
    if (path === '/issues/t1' && method === 'PATCH' && body?.comment?.includes('retrying')) retried = true;
    if (path === '/issues/t1' && method === 'GET' && retried) return { ...fake.tasks.t1, status: 'done' };
    if (/\/issues\/t1\/comments$/.test(path)) return [{ createdAt: later(), authorAgentId: null, authorUserId: null, body: 'Paperclip tried to continue this task again, but it still could not continue.' }];
    if (/\/issues\/t1\/runs$/.test(path)) return [{ id: 'run9', status: 'failed', createdAt: later() }];
    if (/\/heartbeat-runs\/run9$/.test(path)) return { errorCode: 'setup_failed', error: 'Project is private and the actor is not an access member.' };
    return undefined;
  });
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-20: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-20', run: 'r1', stage: 'coding' });
  const lines = [];
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-20', run: 'r1', ...quiet, log: (m) => lines.push(m) });
  restore();
  assert.equal(rc, 0, 'the retry went through');
  assert.ok(lines.some((l) => /blocked by Paperclip, not the agent \(setup_failed: Project is private/.test(l)), lines.join('\n'));
  const unblock = fake.calls.find((c) => c.method === 'PATCH' && c.body?.status === 'todo' && /retrying/.test(c.body.comment ?? ''));
  assert.ok(unblock, 'back to todo with a comment');
  assert.ok(fake.calls.some((c) => c.method === 'POST' && c.path === '/agents/fse-id/wakeup'), 'executor woken');
});

test('a task the agent blocked this round (it said why) ends the round, with its reason in the log', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'blocked' }]);
  const restore = withRoutes((path) => {
    if (/\/issues\/t1\/comments$/.test(path)) return [
      { createdAt: '2020-01-01T00:00:00Z', authorAgentId: 'fse-id', body: 'an old block from an earlier round' },
      { createdAt: new Date(Date.now() + 1000).toISOString(), authorAgentId: 'fse-id', body: 'Blocked: the Linear scope\nexcludes web/.' },
    ];
    return undefined;
  });
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-21: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-21', run: 'r1', stage: 'coding' });
  const lines = [];
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-21', run: 'r1', ...quiet, log: (m) => lines.push(m) });
  restore();
  assert.equal(rc, 1);
  assert.ok(lines.some((l) => /blocked by the agent: Blocked: the Linear scope excludes web\/\./.test(l)), lines.join('\n'));
  assert.ok(!fake.calls.some((c) => c.method === 'PATCH' && /retrying/.test(c.body?.comment ?? '')), 'no retry');
});

test('a retry on a task left blocked from an earlier round reopens it with the new round', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-22: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-22', run: 'r1', stage: 'coding' });
  fake.tasks.t1.status = 'blocked';
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-22: x\ncode it again', reviewPrompt: 'review it', identifier: 'ENG-22', run: 'r2', stage: 'coding' });
  const reopen = fake.calls.filter((c) => c.method === 'PATCH' && c.body?.reopen).pop();
  assert.equal(reopen.body.status, 'todo');
  assert.match(reopen.body.comment, /round 2: coding/);
  assert.match(reopen.body.description, /code it again/);
});

test('the shared rules say: one root install with the lockfile, and pnpm exec instead of npx (inline and skill)', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  const icfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: icfg, profile, cwd: work, prompt: 'Linear issue ENG-30: x\ncode it', identifier: 'ENG-30', run: 'r1', stage: 'coding' });
  await pc.startPaperclipStage({ cfg: icfg, profile, cwd: work, prompt: 'Linear issue ENG-31: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-31', run: 'r1', stage: 'coding' });
  for (const text of [fake.tasks.t1.description, fake.tasks.t2.description, pc.taskSkillMarkdown(['make env'])]) {
    assert.match(text, /Install dependencies once, after the setup: one install at the repo root with its lockfile \(e\.g\. `pnpm install --frozen-lockfile`\)\. No partial or filtered installs first\./);
    assert.match(text, /never use `npx`: run tools with `pnpm exec <bin>`/);
  }
});

test('Paperclip\'s "## Workspace Ready" note under the agent\'s name is not the agent blocking: the activity says who did', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'blocked' }]);
  const later = () => new Date(Date.now() + 1000).toISOString();
  let retried = false;
  const restore = withRoutes((path, method, body) => {
    if (path === '/issues/t1' && method === 'PATCH' && body?.comment?.includes('retrying')) retried = true;
    if (path === '/issues/t1' && method === 'GET' && retried) return { ...fake.tasks.t1, status: 'done' };
    if (/\/issues\/t1\/comments$/.test(path)) return [
      { createdAt: later(), authorAgentId: 'fse-id', authorType: 'agent', body: '## Workspace Ready\n- Strategy: `git_worktree`' },
      { createdAt: later(), authorType: 'system', body: 'The task\'s workspace could not be used, so the agent did not start.' },
    ];
    if (/\/issues\/t1\/activity$/.test(path)) return [{ createdAt: later(), actorType: 'system', action: 'issue.updated', details: { status: 'blocked', recoveryCause: 'workspace_validation_failed' } }];
    if (/\/issues\/t1\/runs$/.test(path)) return [];
    return undefined;
  });
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-40: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-40', run: 'r1', stage: 'coding' });
  const lines = [];
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-40', run: 'r1', ...quiet, log: (m) => lines.push(m) });
  restore();
  assert.equal(rc, 0, lines.join('\n'));
  assert.ok(lines.some((l) => /blocked by Paperclip, not the agent \(workspace_validation_failed\)/.test(l)), lines.join('\n'));
});

test('a block the activity puts on the agent ends the round with the agent\'s own comment, not Paperclip\'s note', async () => {
  const { work } = repo();
  fakePaperclip([{ status: 'blocked' }]);
  const later = () => new Date(Date.now() + 1000).toISOString();
  const restore = withRoutes((path) => {
    if (/\/issues\/t1\/comments$/.test(path)) return [
      { createdAt: later(), authorAgentId: 'fse-id', body: 'Blocked: needs the scope widened to web/.' },
      { createdAt: later(), authorAgentId: 'fse-id', body: '## Workspace Ready\n- Branch: x' },
    ];
    if (/\/issues\/t1\/activity$/.test(path)) return [{ createdAt: later(), actorType: 'agent', action: 'issue.updated', details: { status: 'blocked' } }];
    return undefined;
  });
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-41: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-41', run: 'r1', stage: 'coding' });
  const lines = [];
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-41', run: 'r1', ...quiet, log: (m) => lines.push(m) });
  restore();
  assert.equal(rc, 1);
  assert.ok(lines.some((l) => /blocked by the agent: Blocked: needs the scope widened to web\/\./.test(l)), lines.join('\n'));
});

test('a per-issue maxRounds (state/paperclip/<ID>.task.json) is read on every poll: raising it keeps a live loop going', async () => {
  const { work } = repo();
  const over = { status: 'in_review', executionState: { status: 'pending', currentStageType: 'review', changesRequestedCount: 3 } };
  const fake = fakePaperclip([over, over, { status: 'done', executionState: { status: 'completed', changesRequestedCount: 3 } }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } }; // maxRounds 2
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-50: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-50', run: 'r1', stage: 'coding' });
  pc.saveIssueTask('ENG-50', { ...pc.readIssueTask('ENG-50'), maxRounds: 6 });
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-50', run: 'r1', ...quiet });
  assert.equal(rc, 0);
  assert.ok(!fake.calls.some((c) => c.method === 'PATCH' && /stopped after/.test(c.body?.comment ?? '')), 'loop not stopped');
});

test('paperclip-reattach: refuses a run whose waiter already ended; --max-rounds must be a number', () => {
  const home = mkdtempSync(join(tmpdir(), 'pc-reattach-'));
  const st = join(home, 'state');
  mkdirSync(join(st, 'paperclip'), { recursive: true });
  writeFileSync(join(st, 'lifecycle.json'), JSON.stringify({ 'ENG-60': { state: 'coding', history: [], session: { run: 'zz9', pid: 999999, logPath: join(st, 'x.log') } } }));
  writeFileSync(join(st, 'paperclip', 'ENG-60-zz9.json'), JSON.stringify({ cwd: home }));
  writeFileSync(join(st, 'paperclip', 'ENG-60.task.json'), JSON.stringify({ taskId: 't9', rounds: 1 }));
  const bin = new URL('../bin/issue-miner.js', import.meta.url).pathname;
  const run = (...a) => spawnSync(process.execPath, [bin, 'paperclip-reattach', ...a], { encoding: 'utf8', env: { ...process.env, ISSUE_MINER_HOME: home, ISSUE_MINER_STATE_DIR: st } });
  const r = run('ENG-60', '--max-rounds', '6');
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /run zz9 has no live waiter \(it ended\); `issue-miner start ENG-60` retries the stage/);
  assert.match(run('ENG-60', '--max-rounds', 'x').stdout + run('ENG-60', '--max-rounds', 'x').stderr, /Usage: issue-miner paperclip-reattach/);
});

test('a local branch behind origin (a remote round pushed more) is fast-forwarded, not pushed', async () => {
  const { work, origin } = repo();
  sh(work, 'push', '-q', 'origin', 'feature/eng-1');
  const other = join(mkdtempSync(join(tmpdir(), 'pc-loop-other-')), 'o');
  spawnSync('git', ['clone', '-q', '-b', 'feature/eng-1', origin, other]);
  sh(other, 'config', 'user.email', 't@t'); sh(other, 'config', 'user.name', 't');
  writeFileSync(join(other, 'b.txt'), 'b\n'); sh(other, 'add', '.'); sh(other, 'commit', '-qm', 'remote round'); sh(other, 'push', '-q', 'origin', 'feature/eng-1');
  const remoteHead = sh(other, 'rev-parse', 'HEAD');
  fakePaperclip([{ status: 'done' }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-70: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-70', run: 'r1', stage: 'coding' });
  assert.equal(sh(work, 'rev-parse', 'HEAD'), remoteHead, 'caught up with origin');
  assert.equal(sh(origin, 'rev-parse', 'feature/eng-1'), remoteHead, 'origin untouched');
});

/** A clone of the repo's origin with one more commit pushed to feature/eng-1 (a remote round). */
function remoteRound(origin, file = 'b.txt') {
  const other = join(mkdtempSync(join(tmpdir(), 'pc-loop-other-')), 'o');
  spawnSync('git', ['clone', '-q', '-b', 'feature/eng-1', origin, other]);
  sh(other, 'config', 'user.email', 't@t'); sh(other, 'config', 'user.name', 't');
  writeFileSync(join(other, file), `${file}\n`); sh(other, 'add', '.'); sh(other, 'commit', '-qm', 'remote round'); sh(other, 'push', '-q', 'origin', 'feature/eng-1');
  return sh(other, 'rev-parse', 'HEAD');
}

test('a branch that diverged from origin is never pushed (no force-push): the stage stops with an attention line', async () => {
  const { work, origin } = repo();
  sh(work, 'push', '-q', 'origin', 'feature/eng-1');
  const remoteHead = remoteRound(origin);
  writeFileSync(join(work, 'c.txt'), 'local\n'); sh(work, 'add', '.'); sh(work, 'commit', '-qm', 'local only');
  const localHead = sh(work, 'rev-parse', 'HEAD');
  const fake = fakePaperclip([{ status: 'done' }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  const err = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-71: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-71', run: 'r1', stage: 'coding' }).then(() => null, (e) => e);
  assert.ok(err, 'the stage fails');
  assert.match(err.attention, /feature\/eng-1 has diverged from origin \(local [0-9a-f]{7}, origin [0-9a-f]{7}\)/);
  assert.match(err.attention, /never force-pushes/);
  assert.match(err.attention, /`issue-miner start ENG-71`/);
  assert.equal(sh(origin, 'rev-parse', 'feature/eng-1'), remoteHead, 'origin untouched');
  assert.equal(sh(work, 'rev-parse', 'HEAD'), localHead, 'local untouched');
  assert.equal(fake.calls.length, 0, 'no task touched');
});

test('a local branch ahead of origin is pushed (a fast-forward); a branch origin lacks is pushed too', async () => {
  const { work, origin } = repo();
  assert.equal(pc.syncBranch(work, 'feature/eng-1', 'ENG-72'), 'pushed', 'first round: origin has no branch yet');
  writeFileSync(join(work, 'c.txt'), 'more\n'); sh(work, 'add', '.'); sh(work, 'commit', '-qm', 'local fix');
  assert.equal(pc.syncBranch(work, 'feature/eng-1', 'ENG-72'), 'pushed');
  assert.equal(sh(origin, 'rev-parse', 'feature/eng-1'), sh(work, 'rev-parse', 'HEAD'));
  assert.equal(pc.syncBranch(work, 'feature/eng-1', 'ENG-72'), 'same');
  const remoteHead = remoteRound(origin);
  assert.equal(pc.syncBranch(work, 'feature/eng-1', 'ENG-72'), 'fast-forwarded');
  assert.equal(sh(work, 'rev-parse', 'HEAD'), remoteHead);
});

test('an origin that cannot be fetched stops the round before any push (a stale origin ref would race the agent)', () => {
  const { work } = repo();
  sh(work, 'remote', 'set-url', 'origin', join(tmpdir(), 'no-such-origin.git'));
  assert.throws(() => pc.syncBranch(work, 'feature/eng-1', 'ENG-73'), (e) => /could not fetch feature\/eng-1 from origin/.test(e.attention) && /issue-miner start ENG-73/.test(e.attention));
});

test('a blocked task is reopened for the new round: back to todo, a comment with why it stopped and where the new context is', async () => {
  const { work } = repo();
  const fake = fakePaperclip([]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-80: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-80', run: 'r1', stage: 'coding' });
  fake.tasks.t1.status = 'blocked';
  const restore = withRoutes((path) => {
    if (/\/issues\/t1\/comments$/.test(path)) return [{ createdAt: new Date(Date.now() + 1000).toISOString(), authorAgentId: 'fse-id', body: 'Blocked: which\nendpoint?' }];
    if (/\/issues\/t1\/activity$/.test(path)) return [{ createdAt: new Date(Date.now() + 1000).toISOString(), actorType: 'agent', details: { status: 'blocked' } }];
    return undefined;
  });
  const rec = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-80: x\nLinear comments: use /v2', reviewPrompt: 'review it', identifier: 'ENG-80', run: 'r2', stage: 'coding' });
  restore();
  assert.equal(rec.taskId, 't1', 'same task');
  assert.equal(rec.reopenedFrom, 'blocked');
  assert.equal(fake.tasks.t1.status, 'todo');
  const reopen = fake.calls.filter((c) => c.method === 'PATCH' && c.body?.reopen).pop().body;
  assert.match(reopen.comment, /issue-miner round 2: coding/);
  assert.match(reopen.comment, /Reopened from blocked \(the last round stopped on: Blocked: which endpoint\?\)/);
  assert.match(reopen.comment, /latest comments included/);
  assert.match(reopen.description, /use \/v2/);
  assert.ok(!fake.calls.some((c) => c.body?.resume), 'one PATCH was enough');
});

test('a blocked task that stays blocked after the reopen: once more with resume intent, then a clear attention line', async () => {
  const { work } = repo();
  const fake = fakePaperclip([]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-81: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-81', run: 'r1', stage: 'coding' });
  fake.tasks.t1.status = 'blocked';
  // Paperclip re-blocks it at once, every time.
  const restore = withRoutes((path, method) => (path === '/issues/t1' && method === 'GET' ? { ...fake.tasks.t1, status: 'blocked' } : undefined));
  const err = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-81: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-81', run: 'r2', stage: 'coding' }).then(() => null, (e) => e);
  restore();
  assert.ok(err);
  assert.match(err.attention, /Paperclip keeps task WER-1 blocked: reopening it for round 2 \(coding\) did not stick/);
  const resume = fake.calls.find((c) => c.method === 'PATCH' && c.body?.resume);
  assert.equal(resume.body.status, 'todo');
  assert.ok(resume.body.comment, 'resume needs a comment');
});

test('a blocked task other Paperclip tasks block (unresolved blockers): an attention line, not a raw 422', async () => {
  const { work } = repo();
  const fake = fakePaperclip([]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-82: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-82', run: 'r1', stage: 'coding' });
  fake.tasks.t1.status = 'blocked';
  const base = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'PATCH' && JSON.parse(opts.body).reopen) return { ok: false, status: 422, text: async () => '{"error":"Issue is blocked by unresolved blockers"}' };
    return base(url, opts);
  };
  const err = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-82: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-82', run: 'r2', stage: 'coding' }).then(() => null, (e) => e);
  globalThis.fetch = base;
  assert.match(err.attention, /WER-1 is blocked by other Paperclip tasks \(unresolved blockers\)/);
});

test('a cancelled task: the new round goes to a fresh task that points back to it; the per-issue maxRounds carries over', async () => {
  const { work } = repo();
  const fake = fakePaperclip([]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-83: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-83', run: 'r1', stage: 'coding' });
  pc.saveIssueTask('ENG-83', { ...pc.readIssueTask('ENG-83'), maxRounds: 6, reviewedHead: 'abc' });
  fake.tasks.t1.status = 'cancelled';
  const rec = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-83: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-83', run: 'r2', stage: 'coding' });
  assert.equal(rec.taskId, 't2');
  assert.deepEqual(rec.replaced, { taskRef: 'WER-1', why: 'cancelled', maxRounds: 6 });
  const t = pc.readIssueTask('ENG-83');
  assert.deepEqual([t.taskId, t.rounds, t.reviewedHead, t.maxRounds], ['t2', 1, null, 6]);
  assert.match(fake.tasks.t2.comment, /Continues WER-1 \(cancelled\)/);
  assert.equal(fake.tasks.t1.status, 'cancelled', 'the cancelled task is left alone');
});

test('a start while the same stage\'s round still runs on Paperclip waits on that round again: no new round, no push', async () => {
  const { work, origin } = repo();
  const review = { status: 'in_review', executionState: { status: 'pending', currentStageType: 'review' } };
  const fake = fakePaperclip([review, review, review, { status: 'done', executionState: { status: 'completed' } }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  const r1 = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-90: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-90', run: 'r1', stage: 'coding' });
  // The agent pushed meanwhile, and a local commit diverged: a push now would fail (11:21, 13:21).
  remoteRound(origin);
  writeFileSync(join(work, 'c.txt'), 'local\n'); sh(work, 'add', '.'); sh(work, 'commit', '-qm', 'local');
  const before = fake.calls.length;
  const r2 = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-90: x\ncode it again', reviewPrompt: 'review it', identifier: 'ENG-90', run: 'r2', stage: 'coding' });
  assert.equal(r2.reattachedFrom, 'r1');
  assert.match(r2.reattachedStatus, /^in_review/);
  assert.deepEqual([r2.taskId, r2.startedAt, r2.withReview], [r1.taskId, r1.startedAt, true], 'the live round, as it started');
  assert.deepEqual(fake.calls.slice(before).map((c) => c.method), ['GET'], 'only a look at the task');
  assert.equal(pc.readIssueTask('ENG-90').rounds, 1, 'no new round');
  // Its own run record: the waiter and on-exit of r2 take that round over.
  assert.equal(await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-90', run: 'r2', ...quiet }), 1, 'done, but the diverged local branch cannot take the agent\'s work');
});

test('a start of another stage, or after the round ended, is a new round (no reattach)', async () => {
  const { work } = repo();
  const fake = fakePaperclip([]); // the task stays as set: todo after each round starts
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-91: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-91', run: 'r1', stage: 'coding' });
  const r2 = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-91: x\nfix QA', reviewPrompt: 'review it', identifier: 'ENG-91', run: 'r2', stage: 'qa-fixing' });
  assert.equal(r2.reattachedFrom, undefined);
  assert.equal(pc.readIssueTask('ENG-91').rounds, 2);
  fake.tasks.t1.status = 'done';
  const r3 = await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-91: x\nfix QA', reviewPrompt: 'review it', identifier: 'ENG-91', run: 'r3', stage: 'qa-fixing' });
  assert.equal(r3.reattachedFrom, undefined);
});

test('the loop waiter: paperclip.loop.timeoutMin, counted from the waiter\'s start; on timeout an attention line says the task is live and how to wait again', async () => {
  const { work } = repo();
  const review = { status: 'in_review', executionState: { status: 'pending', currentStageType: 'review' } };
  fakePaperclip([review]);
  const tcfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false, timeoutMin: 1, loop: { ...cfg.paperclip.loop, timeoutMin: 30 } } };
  assert.equal(pc.loopSettings(tcfg).timeoutMin, 30);
  assert.equal(pc.loopSettings(cfg).timeoutMin, 480, 'default: a whole review loop');
  await pc.startPaperclipStage({ cfg: tcfg, profile, cwd: work, prompt: 'Linear issue ENG-92: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-92', run: 'r1', stage: 'coding' });
  // A round that started long ago (a reattached waiter): the waiter still gets its full time.
  const file = join(state, 'paperclip', 'ENG-92-r1.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), startedAt: '2020-01-01T00:00:00Z' }));
  const now = Date.now;
  let t = now();
  let polls = 0;
  Date.now = () => t;
  const lines = [];
  try {
    const rc = await pc.waitPaperclipStage({ cfg: tcfg, identifier: 'ENG-92', run: 'r1', ...quiet, log: (m) => lines.push(m), sleep: async () => { polls += 1; t += 60_000; } });
    assert.equal(rc, 124);
  } finally { Date.now = now; }
  assert.ok(polls >= 29 && polls <= 31, `waited ~30 min, not 1 (polls: ${polls})`);
  const att = pc.readRunAttention('ENG-92', 'r1');
  assert.match(att, /issue-miner stopped waiting after 30 min, but Paperclip task WER-1 is still live \(in_review · /);
  assert.match(att, /`issue-miner start ENG-92` waits on that round again \(no new round, no push\)/);
  assert.match(att, /paperclip\.loop\.timeoutMin/);
  assert.ok(lines.some((l) => /timed out after 30 min/.test(l)));
});

test('the reviewer is told never to hand the task to a person: in the skill, the inline rules and the short description', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'done' }]);
  const icfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: icfg, profile, cwd: work, prompt: 'Linear issue ENG-100: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-100', run: 'r1', stage: 'coding' });
  await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-101: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-101', run: 'r1', stage: 'coding' });
  const rule = "Never reassign the task to a person during review. Put items that need a person under a 'Needs a person' heading; your verdict is always request changes or approve.";
  for (const text of [fake.tasks.t1.description, fake.tasks.t2.description, pc.taskSkillMarkdown([])]) assert.ok(text.includes(rule), text);
  // A plain round (no reviewer) does not carry it in its description.
  const fake2 = fakePaperclip([{ status: 'done' }]);
  await pc.startPaperclipStage({ cfg: icfg, profile, cwd: work, prompt: 'Linear issue ENG-102: x\nfinal review', identifier: 'ENG-102', run: 'r1', stage: 'final-reviewing' });
  assert.ok(!fake2.tasks.t1.description.includes(rule));
});

test('a hand-off whose wake Paperclip parked: the new agent participant is woken ~30 s after it (default), once, and not while a run is live', async () => {
  const { work } = repo();
  const review = { status: 'in_review', assigneeAgentId: 'staff-id', executionState: { status: 'pending', currentStageType: 'review', currentParticipant: { type: 'agent', agentId: 'staff-id' } } };
  const fake = fakePaperclip([review, review, review, review, review, review, { status: 'done', executionState: { status: 'completed' } }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  assert.equal(pc.loopSettings(scfg).wakeAfterMin, 0.5);
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-103: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-103', run: 'r1', stage: 'coding' });
  let liveRun = false;
  const restore = withRoutes((path) => (/\/issues\/t1\/runs$/.test(path) ? (liveRun ? [{ agentId: 'staff-id', status: 'running' }] : []) : undefined));
  const now = Date.now;
  let t = now();
  Date.now = () => t;
  const wakesAt = [];
  try {
    // Polls every 20 s: the first wake comes at the second poll after the hand-off (>= 30 s).
    assert.equal(await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-103', run: 'r1', ...quiet, sleep: async () => { t += 20_000; } }), 0);
  } finally { Date.now = now; restore(); }
  for (const c of fake.calls) if (c.method === 'POST' && c.path === '/agents/staff-id/wakeup') wakesAt.push(c);
  assert.equal(wakesAt.length, 1, 'one wake per hand-off');

  // A live run for the participant: no wake.
  const { work: w2 } = repo();
  const fake2 = fakePaperclip([review, review, review, { status: 'done', executionState: { status: 'completed' } }]);
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: w2, prompt: 'Linear issue ENG-104: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-104', run: 'r1', stage: 'coding' });
  liveRun = true;
  const restore2 = withRoutes((path) => (/\/issues\/t1\/runs$/.test(path) ? [{ agentId: 'staff-id', status: 'running' }] : undefined));
  let t2 = now();
  Date.now = () => t2;
  try {
    assert.equal(await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-104', run: 'r1', ...quiet, sleep: async () => { t2 += 20_000; } }), 0);
  } finally { Date.now = now; restore2(); }
  assert.ok(!fake2.calls.some((c) => c.method === 'POST' && /wakeup$/.test(c.path)), 'a live run is left alone');
  const hand = readFileSync(join(state, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.id === 'ENG-103' && e.handoff);
  assert.deepEqual(hand.map((e) => e.handoff), ['pcStaff'], 'one hand-off event, named after the agents profile');
});

test('loop.wakeAfterMin still sets the hand-off wake delay', async () => {
  const { work } = repo();
  const review = { status: 'in_review', executionState: { status: 'pending', currentStageType: 'review', currentParticipant: { type: 'agent', agentId: 'staff-id' } } };
  const fake = fakePaperclip([review, review, review, review, { status: 'done', executionState: { status: 'completed' } }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false, loop: { ...cfg.paperclip.loop, wakeAfterMin: 5 } } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-105: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-105', run: 'r1', stage: 'coding' });
  const now = Date.now;
  let t = now();
  Date.now = () => t;
  try {
    assert.equal(await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-105', run: 'r1', ...quiet, sleep: async () => { t += 20_000; } }), 0);
  } finally { Date.now = now; }
  assert.ok(!fake.calls.some((c) => /wakeup$/.test(c.path)), 'only ~80 s of hand-off: under 5 min, no wake');
});

test('a person as the participant: an attention line at once (task link, latest comment), no watchdog meanwhile, cleared when it moves on', async () => {
  const { work } = repo();
  const person = { status: 'in_review', assigneeUserId: 'u1', executionState: { status: 'pending', currentStageType: 'review', currentParticipant: { type: 'user', userId: 'u1' } } };
  const fake = fakePaperclip([person, person, person, person, person, { status: 'done', executionState: { status: 'completed' } }]);
  const wcfg = { ...cfg, agents: { ...cfg.agents, pcQa: { agentId: 'qa-id' } }, paperclip: { ...cfg.paperclip, skill: false, loop: { ...cfg.paperclip.loop, watchdog: { agent: 'pcQa', afterMin: 0 } } } };
  await pc.startPaperclipStage({ cfg: wcfg, profile, cwd: work, prompt: 'Linear issue ENG-106: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-106', run: 'r1', stage: 'coding' });
  const restore = withRoutes((path) => (/\/issues\/t1\/comments$/.test(path) ? [
    { createdAt: '2026-01-01T00:00:00Z', authorAgentId: 'staff-id', body: 'older' },
    { createdAt: '2026-01-01T00:01:00Z', authorAgentId: 'staff-id', body: 'Needs a person:\nconfirm that no client uses me.bookings.' },
  ] : undefined));
  const lines = [];
  const now = Date.now;
  let t = now();
  Date.now = () => (t += 1000);
  try {
    assert.equal(await pc.waitPaperclipStage({ cfg: wcfg, identifier: 'ENG-106', run: 'r1', ...quiet, log: (m) => lines.push(m) }), 0);
  } finally { Date.now = now; restore(); }
  const said = lines.filter((l) => /is waiting on you in Paperclip/.test(l));
  assert.deepEqual(said, ['WER-1 is waiting on you in Paperclip: https://pc.test/issues/WER-1 - Needs a person: confirm that no client uses me.bookings.'], 'once per hand-off');
  const ev = readFileSync(join(state, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.id === 'ENG-106');
  assert.ok(ev.some((e) => e.type === 'attention' && /WER-1 is waiting on you in Paperclip/.test(e.msg)));
  assert.ok(ev.some((e) => e.handoff === 'person' && /WER-1 is with a person/.test(e.msg)), 'the hand-off to a person is in the feed');
  assert.ok(!fake.calls.some((c) => /\/watchdog$/.test(c.path)), 'waiting on a person is not "no progress"');
  assert.ok(lines.some((l) => /no longer waits on a person/.test(l)));
});

test('a person answered and handed the task back to an agent: Paperclip still names the person as participant, but nobody waits on a person', async () => {
  const { work } = repo();
  // The stage's participant stays the person, the task is in_progress with the coder.
  const back = { status: 'in_progress', assigneeAgentId: 'fse-id', executionState: { status: 'changes_requested', currentStageType: 'review', currentParticipant: { type: 'user', userId: 'u1' } } };
  const fake = fakePaperclip([back, back, back, { status: 'done', executionState: { status: 'completed' } }]);
  await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-131: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-131', run: 'r1', stage: 'coding' });
  const lines = [];
  assert.equal(await pc.waitPaperclipStage({ cfg, identifier: 'ENG-131', run: 'r1', ...quiet, log: (m) => lines.push(m) }), 0);
  assert.ok(!lines.some((l) => /is waiting on you in Paperclip/.test(l)), lines.join('\n'));
  const ev = readFileSync(join(state, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.id === 'ENG-131');
  assert.ok(!ev.some((e) => e.type === 'attention'));
  assert.ok(!ev.some((e) => e.handoff === 'person'));
  assert.ok(fake.calls.length > 0);
});

test('transient Paperclip errors (502/503/504/530, network) are retried with backoff, one log line per outage; a 4xx fails at once', async () => {
  const s = { url: 'https://pc.test', apiKey: 'k', retryForMs: 300_000 };
  const lines = [];
  const slept = [];
  s.log = (m) => lines.push(m);
  s.sleep = async (ms) => { slept.push(ms); };
  const base = globalThis.fetch;
  const answers = [
    () => ({ ok: false, status: 502, text: async () => 'Bad gateway' }),
    () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); },
    () => ({ ok: false, status: 530, text: async () => '' }),
    () => ({ ok: true, status: 200, text: async () => '{"id":"t1"}' }),
  ];
  let i = 0;
  globalThis.fetch = async () => answers[i++]();
  try {
    assert.deepEqual(await pc.api(s, 'GET', '/issues/t1'), { id: 't1' });
    assert.deepEqual(slept, [5_000, 10_000, 20_000], 'backoff');
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], /^paperclip unreachable \(GET \/issues\/t1: paperclip GET \/issues\/t1: 502 Bad gateway\): retrying for up to 5 min/);
    assert.match(lines[1], /^paperclip reachable again after \d+ s \(3 retries\)/);

    // A 4xx: no retry.
    i = 0; slept.length = 0; lines.length = 0;
    globalThis.fetch = async () => { i += 1; return { ok: false, status: 409, text: async () => 'conflict' }; };
    await assert.rejects(pc.api(s, 'PATCH', '/issues/t1', {}), /409 conflict/);
    assert.deepEqual([i, slept.length, lines.length], [1, 0, 0]);

    // An outage longer than the budget: it gives up, the caller sees the error.
    const now = Date.now;
    let t = now();
    Date.now = () => t;
    s.sleep = async (ms) => { t += ms; };
    i = 0;
    globalThis.fetch = async () => { i += 1; return { ok: false, status: 503, text: async () => 'down' }; };
    try {
      await assert.rejects(pc.api(s, 'GET', '/issues/t1'), /503 down/);
    } finally { Date.now = now; }
    assert.ok(i >= 5 && i <= 9, `attempts within ~5 min: ${i}`);
    assert.equal(lines.length, 2, 'one line when it starts, one when it gives up');
    assert.match(lines[1], /still unreachable after \d+ s: giving up/);
  } finally { globalThis.fetch = base; }
  assert.equal(pc.isTransient(new Error('paperclip GET /x: 404 nope')), false);
  assert.equal(pc.isTransient(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), true);
});

test('a waiter rides out a gateway outage: the round goes on instead of a failed poll', async () => {
  const { work } = repo();
  const fake = fakePaperclip([{ status: 'in_progress' }, { status: 'done' }]);
  const scfg = { ...cfg, paperclip: { ...cfg.paperclip, skill: false } };
  await pc.startPaperclipStage({ cfg: scfg, profile, cwd: work, prompt: 'Linear issue ENG-107: x\ncode it', reviewPrompt: 'review it', identifier: 'ENG-107', run: 'r1', stage: 'coding' });
  const inner = globalThis.fetch;
  let down = 3;
  globalThis.fetch = async (url, opts = {}) => ((opts.method ?? 'GET') === 'GET' && /\/issues\/t1$/.test(url) && down-- > 0 ? { ok: false, status: 502, text: async () => 'Bad gateway' } : inner(url, opts));
  const lines = [];
  const rc = await pc.waitPaperclipStage({ cfg: scfg, identifier: 'ENG-107', run: 'r1', ...quiet, log: (m) => lines.push(m) });
  globalThis.fetch = inner;
  assert.equal(rc, 0);
  assert.ok(!lines.some((l) => /poll failed/.test(l)), lines.join('\n'));
  assert.equal(lines.filter((l) => /paperclip unreachable/.test(l)).length, 1);
  assert.ok(fake.calls.length > 0);
});

test('a fetch or push that fails on the way to GitHub (ssh reset, timeout) is retried; a wrong ref or key is not', () => {
  const reset = 'kex_exchange_identification: read: Connection reset by peer\nConnection reset by 140.82.121.4 port 22\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.';
  const denied = 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.';
  assert.equal(pc.transientGitError(reset), true);
  assert.equal(pc.transientGitError(denied), false);
  assert.equal(pc.transientGitError("fatal: couldn't find remote ref feature/x"), false);
  assert.equal(pc.transientGitError("fatal: '/tmp/x.git' does not appear to be a git repository\nfatal: Could not read from remote repository."), false);
  assert.equal(pc.gitWhy(reset), 'Connection reset by 140.82.121.4 port 22; fatal: Could not read from remote repository.', "ssh's own line says why");
  assert.equal(pc.gitWhy(denied), 'git@github.com: Permission denied (publickey).; fatal: Could not read from remote repository.');

  const runs = (...results) => { const calls = []; return { calls, run: (cwd, args) => { calls.push(args); return results[calls.length - 1]; } }; };
  const slept = [];
  const opts = (r) => ({ run: r.run, sleep: (ms) => slept.push(ms), delays: [2000, 8000], log: () => {} });
  let r = runs({ ok: false, err: reset }, { ok: true, out: '', err: '' });
  assert.equal(pc.gitRemote('/w', ['fetch', 'origin', 'b'], opts(r)).ok, true);
  assert.deepEqual([r.calls.length, slept], [2, [2000]]);
  r = runs({ ok: false, err: denied });
  assert.equal(pc.gitRemote('/w', ['fetch', 'origin', 'b'], opts(r)).ok, false);
  assert.equal(r.calls.length, 1, 'a denied key fails every time: no retry');
  slept.length = 0;
  r = runs({ ok: false, err: reset }, { ok: false, err: reset }, { ok: false, err: reset });
  assert.equal(pc.gitRemote('/w', ['push', 'origin', 'b'], opts(r)).ok, false);
  assert.deepEqual([r.calls.length, slept], [3, [2000, 8000]], 'three tries, then it stops');
});
