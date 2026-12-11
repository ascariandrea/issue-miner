// Paperclip loop mode end to end, against a fake Paperclip server: coding runs as the issue's
// one Paperclip task (code → review → approved there), issue-miner skips its own review of
// that head, then opens the PR and runs QA as usual.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup, waitFor, stateDump } from './helpers/e2e.mjs';

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** The executor's work on the branch, as the remote agent would push it. */
function agentCommits(origin, branch) {
  const dir = mkdtempSync(join(tmpdir(), 'pc-agent-'));
  spawnSync('git', ['clone', '-q', '-b', branch, origin, dir]);
  const n = (agentCommits.n = (agentCommits.n ?? 0) + 1);
  writeFileSync(join(dir, 'api', n === 1 ? 'cart.js' : `fix-${n}.js`), `export const round = ${n};\n`);
  git(dir, 'add', '.');
  git(dir, '-c', 'user.email=a@a', '-c', 'user.name=agent', 'commit', '-qm', 'feat: cart (paperclip)');
  git(dir, 'push', '-q', 'origin', branch);
  rmSync(dir, { recursive: true, force: true });
}

function fakePaperclip(origin, { reviewDoc = true } = {}) {
  const tasks = {};
  const calls = [];
  let n = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const path = req.url.replace(/^\/api/, '').split('?')[0];
      const json = body ? JSON.parse(body) : undefined;
      calls.push({ method: req.method, path, body: json });
      const send = (obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
      let m;
      if (req.method === 'POST' && /\/companies\/[^/]+\/issues$/.test(path)) {
        n += 1;
        tasks[`t${n}`] = { id: `t${n}`, identifier: `WER-${n}`, status: 'backlog', ...json };
        return send(tasks[`t${n}`]);
      }
      if ((m = /^\/issues\/([^/]+)$/.exec(path))) {
        const t = tasks[m[1]];
        if (req.method === 'PATCH') {
          Object.assign(t, json);
          // Assigned: the coder works, the reviewer approves (all inside Paperclip).
          if (json.assigneeAgentId && json.status === 'todo') {
            const branch = /git checkout -B (\S+) origin\//.exec(t.description)?.[1];
            agentCommits(origin, branch);
            if (reviewDoc) t.reviewDoc = JSON.stringify({ identifier: 'ENG-1', round: 0, hasIssues: false, severity: 'none', summary: 'clean (paperclip review loop)', issues: [] });
            Object.assign(t, { status: 'done', executionState: { status: 'completed', changesRequestedCount: 0 } });
          }
          return send(t);
        }
        return send(t);
      }
      if ((m = /^\/issues\/([^/]+)\/documents\/([^/]+)$/.exec(path))) {
        const t = tasks[m[1]];
        if (req.method === 'GET') return /^im-reviews-/.test(m[2]) && t.reviewDoc ? send({ body: t.reviewDoc, updatedByAgentId: 'staff-id', latestRevisionId: 'r1' }) : send({ error: 'nf' }, 404);
        return send({});
      }
      if (/\/companies\/[^/]+\/skills$/.test(path)) return req.method === 'GET' ? send([]) : send({ id: 'sk1', key: 'local/issue-miner-task' });
      if (/\/companies\/[^/]+\/skills\/sk1$/.test(path)) return send({ id: 'sk1', currentVersionId: 'v1' });
      if (/\/runs$/.test(path)) return send([{ runId: 'run1', createdAt: new Date().toISOString(), usageJson: { costUsd: 0.25 } }]);
      if (/\/heartbeat-runs\//.test(path)) return send({ content: '', nextOffset: null });
      return send({});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, tasks, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

async function runLoop({ reviewDoc, summary, finalFinding = false }) {
  const t = setup({ extraEnv: { ISSUE_MINER_PAPERCLIP_API_KEY: 'test-key', ...(finalFinding ? { FAKE_FINAL_FINDING: '1' } : {}) } });
  const real = await fakePaperclip(join(t.root, 'origin.git'), { reviewDoc });
  // The harness's config, plus the two Paperclip profiles and loop mode.
  const cfgPath = join(t.root, 'config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.agents = { ...cfg.agents, pcFse: { backend: 'paperclip', agentId: 'fse-id', projectId: 'proj' }, pcStaff: { backend: 'paperclip', agentId: 'staff-id', projectId: 'proj' } };
  cfg.stageAgents = { ...(cfg.stageAgents ?? {}), coding: 'pcFse', 'final-fixing': 'pcFse' };
  cfg.paperclip = { url: real.url, companyId: 'co', pollSec: 0.2, timeoutMin: 2, loop: { reviewer: 'pcStaff' } };
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  try {
    t.cli('start');
    const lc = await waitFor(() => {
      const cur = t.lifecycle();
      return cur.state === 'pr-open' && cur.qa?.verdict === 'PASS' ? cur : null;
    }, 90_000, 'pr-open with QA PASS', () => stateDump(t.state));
    const states = lc.history.map((h) => h.state);
    assert.deepEqual(states.slice(0, 3), ['coding', 'reviewing', 'opening-pr']);
    // One Paperclip task, with the review policy; no local review session.
    assert.equal(Object.keys(real.tasks).length, 1);
    assert.deepEqual(real.tasks.t1.executionPolicy.stages.map((s) => s.type), ['review']);
    assert.match(real.tasks.t1.description, /## If you are the reviewer[\s\S]*STAGE: REVIEW/);
    assert.ok(!t.stagesSeen().some((s) => /^STAGE: (CODING|REVIEW)/.test(s)), 'neither coding nor review ran locally');
    const events = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
    assert.match(events, /review skipped: Paperclip's review loop already approved [0-9a-f]{7}/);
    assert.equal(lc.reviewSummary, summary);
    if (finalFinding) {
      // The final fix ran on Paperclip (its loop reviewed it): no second final review here.
      assert.equal(t.stagesSeen().filter((s) => /^STAGE: FINAL REVIEW/.test(s)).length, 1, 'one local final review');
      assert.equal((events.match(/review skipped: Paperclip's review loop already approved/g) ?? []).length, 2);
      assert.ok(lc.history.some((h) => h.state === 'final-fixing'));
    }
    assert.ok(git(lc.worktreePath, 'log', '--oneline').includes('feat: cart (paperclip)'), 'the agent\'s commit came back');
  } finally {
    real.server.close();
    rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test('loop mode: coding on Paperclip is reviewed there; issue-miner skips its own review of that head, then PR and QA as usual', () =>
  runLoop({ reviewDoc: true, summary: 'Approved by the Paperclip review loop: clean (paperclip review loop)' }));

test('loop mode: no review document from the reviewer (the review file was set aside) still counts as approved', () =>
  runLoop({ reviewDoc: false, summary: 'Approved by the Paperclip review loop.' }));

test('loop mode: a final fix round on Paperclip is not reviewed a second time by the final re-review', () =>
  runLoop({ reviewDoc: true, summary: 'Approved by the Paperclip review loop: clean (paperclip review loop)', finalFinding: true }));
