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
const pc = await import('../lib/paperclip.js');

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
    if (/\/documents\//.test(path)) return method === 'GET' ? reply(null, 404) : reply({});
    if (/\/watchdog$/.test(path)) return reply({});
    if (/\/runs$/.test(path)) return reply([]);
    return reply({});
  };
  return { calls, tasks };
}

const cfg = {
  paperclip: { url: 'https://pc.test', companyId: 'co', pollSec: 0, timeoutMin: 5, loop: { reviewer: 'pcStaff', approverUserId: 'u-me', maxRounds: 2 } },
  agents: { pcStaff: { agentId: 'staff-id' } },
};
const profile = { name: 'pcFse', backend: 'paperclip', agentId: 'fse-id', projectId: 'proj' };
const quiet = { log: () => {}, writeLog: () => {}, sleep: async () => {} };

test('loopSettings / loopPolicy: reviewer from a profile name; approval only on the first round', () => {
  const loop = pc.loopSettings(cfg);
  assert.equal(loop.reviewerAgentId, 'staff-id');
  assert.deepEqual(pc.loopPolicy(loop, { firstRound: true }).stages.map((s) => s.type), ['review', 'approval']);
  assert.deepEqual(pc.loopPolicy(loop, { firstRound: false }).stages.map((s) => s.type), ['review']);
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
    { status: 'in_review', executionState: { status: 'pending', currentStageType: 'approval', changesRequestedCount: 1 } },
    { status: 'done', executionState: { status: 'completed', changesRequestedCount: 1 } },
  ]);
  const rec = await pc.startPaperclipStage({ cfg, profile, cwd: work, prompt: 'Linear issue ENG-1: Add a cart\ncode it', reviewPrompt: 'review it', identifier: 'ENG-1', run: 'r1', stage: 'coding' });
  assert.equal(rec.loop, true);
  assert.equal(rec.approval, true);
  const task = fake.tasks.t1;
  assert.equal(task.title, 'ENG-1 · Add a cart');
  assert.deepEqual(task.executionPolicy.stages.map((s) => s.type), ['review', 'approval']);
  assert.equal(task.assigneeAgentId, 'fse-id');
  assert.match(task.description, /## If you are the executor[\s\S]*code it[\s\S]*## If you are the reviewer[\s\S]*review it/);
  // Policy set before the assignment (assigning wakes the executor).
  const patches = fake.calls.filter((c) => c.method === 'PATCH');
  assert.ok('executionPolicy' in patches[0].body && !('assigneeAgentId' in patches[0].body));

  const rc = await pc.waitPaperclipStage({ cfg, identifier: 'ENG-1', run: 'r1', ...quiet });
  assert.equal(rc, 0);
  const saved = pc.readIssueTask('ENG-1');
  assert.deepEqual([saved.taskId, saved.reviewedHead, saved.approvedOnce, saved.rounds], ['t1', head, true, 1]);
  const events = readFileSync(join(state, 'events.jsonl'), 'utf8');
  assert.match(events, /Paperclip reviewer approved — your approval is needed on https:\/\/pc\.test\/issues\/WER-1/);

  // The next round (e.g. a QA fix) reopens the same task: review again, no approval stage.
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
  const wcfg = { ...cfg, agents: { ...cfg.agents, pcQa: { agentId: 'qa-id' } }, paperclip: { ...cfg.paperclip, loop: { ...cfg.paperclip.loop, approverUserId: null, watchdog: { agent: 'pcQa', afterMin: 0 } } } };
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
  const wcfg = { ...cfg, paperclip: { ...cfg.paperclip, loop: { ...cfg.paperclip.loop, approverUserId: null, wakeAfterMin: 0 } } };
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
