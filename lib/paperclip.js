// Paperclip backend: run a stage as a task for a Paperclip agent instead of a local session.
//
// A profile in `agents` with `"backend": "paperclip"` (plus `agentId`) routes every stage that
// `stageAgents` maps to it here. The state machine is unchanged: the stage still ends with
// `issue-miner on-exit <id> --rc <rc> --run <run>`, fired by a detached waiter once the task ends.
//
// What crosses the gap between this machine and the agent's sandbox:
//   - code: the issue's branch. It is pushed before the task starts and fast-forwarded back
//     into the local worktree after it ends, so local checks and later stages see the agent's work.
//   - state files (triage verdict, plan, review, QA brief/result…): every STATE_DIR path the
//     prompt names becomes a document on the task. Files that exist are uploaded first; after
//     the task ends, documents the agent wrote or changed are written back to the same paths.
//
// Loop mode (`paperclip.loop`): one task per issue, reused by every Paperclip stage. A coding
// round carries a review policy (the reviewer agent, then on the first round you): Paperclip
// runs code → review → changes → review… by itself and the round ends when the task is done
// (approved). Later rounds (fixes from QA, CI, final review) reopen the same task. A watchdog
// is attached only when the task makes no progress for a while (it would wake on every
// hand-off otherwise).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { STATE_DIR } from './config.js';
import { logEvent } from './events.js';

export const API_KEY_ENV = 'ISSUE_MINER_PAPERCLIP_API_KEY';
const DONE = new Set(['done']);
const STOPPED = new Set(['blocked', 'cancelled']);

/** Document key for a state file path relative to STATE_DIR (Paperclip: ^[a-z][a-z0-9_-]{0,79}$). */
export function docKeyFor(relPath) {
  const slug = String(relPath).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const key = `im-${slug}`;
  if (key.length <= 80) return key;
  const hash = createHash('sha1').update(relPath).digest('hex').slice(0, 8);
  return `${key.slice(0, 71)}-${hash}`;
}

/** STATE_DIR paths a prompt mentions, in order of first appearance. */
export function statePathsIn(prompt, stateDir = STATE_DIR) {
  const root = stateDir.endsWith(sep) ? stateDir : stateDir + sep;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}[^\\s'"\`)<>,;]+`, 'g');
  const seen = [];
  for (const m of String(prompt).matchAll(re)) {
    const p = m[0].replace(/[.:]+$/, '');
    if (!seen.includes(p)) seen.push(p);
  }
  return seen;
}

/** Repo slug (owner/name) from a git remote URL. */
export function repoSlugFromRemote(url) {
  const m = /github\.com[:/]+([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * The task description: how to work in a remote sandbox, then the stage prompt with local
 * state paths replaced by document keys and the local worktree path by the agent's checkout.
 */
export function buildTaskPrompt({ prompt, reviewPrompt = null, stage, identifier, branch, cwd, docs, setup = [] }) {
  const local = (text) => {
    let out = String(text);
    for (const d of [...docs].sort((a, b) => b.path.length - a.path.length)) out = out.split(d.path).join(`issue document "${d.key}"`);
    return cwd ? out.split(cwd).join('<repo checkout>') : out;
  };
  const body = local(prompt);
  const docLines = docs.length
    ? [
        'Files: wherever the instructions say `issue document "<key>"`, use the document with that key on THIS Paperclip task.',
        'Read it with GET and write it with PUT on /api/issues/<this task id>/documents/<key> (format "markdown"; the body is the exact file content: raw JSON with no code fence for JSON files).',
        `Documents on this task: ${docs.map((d) => `"${d.key}"${d.uploaded ? ' (provided)' : ''}`).join(', ')}.`,
      ]
    : [];
  // Setup the agent runs first: the configured commands (paperclip.setup), then the branch.
  const setupLines = [
    'Setup, before anything else:',
    ...[...setup, null].map((cmd, i) => `${i + 1}. ${cmd ? `\`${cmd}\`.` : `In the repo checkout: \`git fetch origin\`, then \`git checkout -B ${branch} origin/${branch}\`.`}`),
  ];
  if (reviewPrompt) return loopTaskPrompt({ body, review: local(reviewPrompt), stage, identifier, branch, docLines, setupLines });
  return [
    `You run one stage ("${stage}") of issue-miner's pipeline for ${identifier}. The next stage may run in another sandbox, so your work must reach git and this task's documents.`,
    '',
    ...setupLines,
    '',
    ...docLines,
    ...(docLines.length ? [''] : []),
    'Before you finish:',
    `- If you changed code: commit, then \`git push origin ${branch}\`. Push even if the instructions below say not to: the branch is how the next stage gets your work. Never force-push; if the push is rejected, fetch and rebase first. Opening or updating a pull request still follows the instructions below.`,
    '- Mark this task done. If you cannot complete the stage, mark it blocked and say why in a comment.',
    '',
    'The instructions below were written for a local checkout: `<repo checkout>` is your repository working directory.',
    '',
    '---',
    '',
    body,
  ].join('\n');
}

/**
 * Loop mode's task description: one round, two roles. The executor does the stage's work;
 * the reviewer (woken by the review stage) reviews it and decides, and Paperclip routes the
 * task between them until the reviewer approves.
 */
function loopTaskPrompt({ body, review, stage, identifier, branch, docLines, setupLines }) {
  return [
    `This task carries issue-miner's work on ${identifier} done on Paperclip. This round: "${stage}". Earlier rounds are in the comments; the instructions below are the current ones.`,
    'Each run may be a fresh sandbox: your work must reach git and this task\'s documents.',
    '',
    ...setupLines,
    '',
    ...docLines,
    ...(docLines.length ? [''] : []),
    'The instructions below were written for a local checkout: `<repo checkout>` is your repository working directory.',
    '',
    '## If you are the executor (this task is assigned to you to do the work)',
    '',
    `- If the reviewer requested changes (its latest comment, and the findings in the review document), fix exactly those, then finish as below.`,
    `- Before you finish: commit, then \`git push origin ${branch}\` (even if the instructions say not to: the branch is how the work moves on; never force-push, fetch and rebase if rejected). Then mark the task done with a short comment (PATCH status "done" + comment). If you cannot do the work, mark it blocked and say why.`,
    '',
    body,
    '',
    '## If you are the reviewer (the review stage woke you)',
    '',
    '- First round: review the branch as the instructions below say. A later round (after you requested changes): check that each finding you asked for is fixed in the new commits, and review those commits; carry over findings that still stand.',
    '- Write the findings where the instructions say, then decide in ONE request: `PATCH /api/issues/<this task id>` with both `status` and `comment`.',
    '  - Request changes (status "in_progress") when a finding is blocking or should-fix and the executor can fix it. The comment lists what to fix.',
    '  - Approve (status "done") otherwise; the comment says what you checked and any nit you leave.',
    '- Do not change code yourself.',
    '',
    review,
  ].join('\n');
}

/** Whether an issue may use a Paperclip profile: all, or only the `paperclip.issues` allowlist. */
export function paperclipAllowed(cfg, identifier) {
  const list = cfg.paperclip?.issues;
  if (!Array.isArray(list)) return true;
  return Boolean(identifier) && list.includes(identifier);
}

/** Exit code for a finished task status (null: still running). */
export function rcForStatus(status) {
  if (DONE.has(status)) return 0;
  if (STOPPED.has(status)) return 1;
  return null;
}

/** The agent's own output (stdout chunks) from a Paperclip run log page (NDJSON records). */
export function runLogChunks(content) {
  const out = [];
  for (const line of String(content ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.stream === 'stdout' && typeof rec.chunk === 'string') out.push(rec.chunk);
    } catch { /* a partial record at a page edge */ }
  }
  return out;
}

/**
 * Copy the task's run logs into this log, so checks that read the stage's session log
 * (review skills called, on-exit) see what the remote agent did.
 */
/** What a task's runs cost (Paperclip's usageJson), or null when no run reports it. */
export function runsCost(list) {
  let total = null;
  for (const run of list ?? []) {
    const u = run?.usageJson ?? run?.usage ?? {};
    const c = u.total_cost_usd ?? u.costUsd ?? u.cost_usd;
    if (typeof c === 'number' && Number.isFinite(c)) total = (total ?? 0) + c;
  }
  return total;
}

async function copyRunLogs(s, taskId, write, since = null) {
  const runs = await api(s, 'GET', `/issues/${taskId}/runs`);
  // A reused task (loop mode) holds every round's runs: only this round's.
  const list = (Array.isArray(runs) ? runs : (runs?.runs ?? runs?.items ?? []))
    .filter((r) => !since || !r?.createdAt || Date.parse(r.createdAt) >= Date.parse(since));
  for (const run of [...list].reverse()) {
    const runId = run?.runId ?? run?.id;
    if (!runId) continue;
    let offset = 0;
    for (let page = 0; page < 200; page++) {
      const res = await api(s, 'GET', `/heartbeat-runs/${runId}/log?offset=${offset}&limitBytes=1048576`);
      for (const chunk of runLogChunks(res?.content)) write(chunk);
      if (typeof res?.nextOffset !== 'number' || res.nextOffset <= offset) break;
      offset = res.nextOffset;
    }
  }
  // The adapter keeps Claude's final result event, so the stream has no cost: issue-miner's
  // cost reader takes the last total_cost_usd in the log, so end with one for the whole task.
  const cost = runsCost(list);
  if (cost !== null) write(`${JSON.stringify({ type: 'result', subtype: 'paperclip', total_cost_usd: Number(cost.toFixed(6)) })}\n`);
}

/** Document body as the file content: strip one wrapping code fence the agent may have added. */
export function fileContentFromDoc(body, path) {
  const text = String(body ?? '');
  if (!path.endsWith('.json')) return text;
  const m = /^\s*```[a-z]*\n([\s\S]*?)\n```\s*$/.exec(text);
  return m ? m[1] + '\n' : text;
}

function settings(cfg) {
  const pc = cfg.paperclip ?? {};
  const apiKey = process.env[API_KEY_ENV];
  if (!pc.url || !pc.companyId) throw new Error('paperclip backend: set paperclip.url and paperclip.companyId in config.json');
  if (!apiKey) throw new Error(`paperclip backend: ${API_KEY_ENV} missing (a Paperclip board API key, in the issue-miner .env)`);
  return {
    url: pc.url.replace(/\/+$/, ''),
    companyId: pc.companyId,
    projects: pc.projects ?? {},
    pollSec: pc.pollSec ?? 20,
    timeoutMin: pc.timeoutMin ?? 240,
    setup: [].concat(pc.setup ?? []),
    apiKey,
  };
}

export async function api(s, method, path, body) {
  const res = await fetch(`${s.url}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${s.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 404 && method === 'GET') return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`paperclip ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

const sha = (text) => createHash('sha1').update(text).digest('hex');
const runFile = (identifier, run) => resolve(STATE_DIR, 'paperclip', `${identifier}-${run}.json`);

/** Loop mode: the issue's one task ({ taskId, taskRef, rounds, approvedOnce, reviewedHead }). */
export const taskFile = (identifier) => resolve(STATE_DIR, 'paperclip', `${identifier}.task.json`);
export function readIssueTask(identifier) {
  try { return JSON.parse(readFileSync(taskFile(identifier), 'utf8')); } catch { return null; }
}
function saveIssueTask(identifier, task) {
  mkdirSync(dirname(taskFile(identifier)), { recursive: true });
  writeFileSync(taskFile(identifier), JSON.stringify(task, null, 2));
}

const REVIEW_STAGES = new Set(['reviewing', 're-reviewing', 'final-reviewing']);

/**
 * `paperclip.loop`, normalized, or null (one task per stage, as before):
 *   reviewer   agent profile name (or agent id) of the review stage
 *   approverUserId   a Paperclip user who signs off the first coding round (optional)
 *   maxRounds  change requests after which issue-miner stops the loop and asks you (4)
 *   watchdog   { agent, afterMin (20), instructions }: attached after afterMin without progress
 */
export function loopSettings(cfg) {
  const l = cfg.paperclip?.loop;
  if (!l) return null;
  const agentId = (ref) => (!ref ? null : cfg.agents?.[ref]?.agentId ?? ref);
  return {
    reviewerAgentId: agentId(l.reviewer),
    approverUserId: l.approverUserId ?? null,
    maxRounds: l.maxRounds ?? 4,
    wakeAfterMin: l.wakeAfterMin ?? 3,
    watchdog: l.watchdog?.agent
      ? { agentId: agentId(l.watchdog.agent), afterMin: l.watchdog.afterMin ?? 20, instructions: l.watchdog.instructions ?? null }
      : null,
  };
}

/** A coding round's execution policy: the reviewer, then (first round only) the approver. */
export function loopPolicy(loop, { firstRound = false } = {}) {
  if (!loop?.reviewerAgentId) return null;
  return {
    mode: 'normal',
    commentRequired: true,
    stages: [
      { type: 'review', participants: [{ type: 'agent', agentId: loop.reviewerAgentId }] },
      ...(loop.approverUserId && firstRound ? [{ type: 'approval', participants: [{ type: 'user', userId: loop.approverUserId }] }] : []),
    ],
  };
}

/** "<ID> · <title>" for the issue's task, from the stage prompt's "Linear issue <ID>: <title>" line. */
export function issueTaskTitle(identifier, prompt) {
  const m = new RegExp(`Linear issue ${identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (.+)`).exec(String(prompt));
  return `${identifier} · ${(m?.[1] ?? 'issue-miner').trim().slice(0, 180)}`;
}

/** Create the stage's task. Returns the run record the waiter needs. */
export async function startPaperclipStage({ cfg, profile, cwd, prompt, reviewPrompt = null, identifier, run, stage }) {
  const s = settings(cfg);
  if (!profile.agentId) throw new Error(`paperclip backend: agent profile "${profile.name}" has no agentId`);
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
  if (!branch || branch === 'HEAD') throw new Error(`paperclip backend: ${cwd} is not on a branch`);
  const slug = repoSlugFromRemote(git(cwd, ['remote', 'get-url', 'origin']).out);
  const projectId = profile.projectId ?? s.projects[slug];
  if (!projectId) throw new Error(`paperclip backend: no Paperclip project for ${slug ?? cwd} (paperclip.projects["${slug}"])`);

  // The agent checks out the branch from origin: publish the local state of it first.
  const push = git(cwd, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
  if (!push.ok) throw new Error(`paperclip backend: git push ${branch} failed: ${push.err.split('\n').pop()}`);

  const loop = loopSettings(cfg);
  if (loop) return startLoopRound({ s, loop, profile, cwd, prompt, reviewPrompt, identifier, run, stage, branch, projectId });

  const docs = statePathsIn(prompt).map((path) => ({ path, key: docKeyFor(relative(STATE_DIR, path)) }));
  const task = await api(s, 'POST', `/companies/${s.companyId}/issues`, {
    title: `${identifier} · ${stage} (${run})`,
    description: '(preparing…)',
    projectId,
    status: 'backlog',
    idempotencyKey: `issue-miner:${identifier}:${run}`,
  });
  for (const d of docs) {
    if (!existsSync(d.path)) continue;
    const content = readFileSync(d.path, 'utf8');
    await api(s, 'PUT', `/issues/${task.id}/documents/${d.key}`, { title: relative(STATE_DIR, d.path), format: 'markdown', body: content || ' ' });
    d.uploaded = sha(content || ' ');
  }
  // Description and assignee last: assigning wakes the agent, and it must find its inputs.
  await api(s, 'PATCH', `/issues/${task.id}`, {
    description: buildTaskPrompt({ prompt, stage, identifier, branch, cwd, docs, setup: s.setup }),
    assigneeAgentId: profile.agentId,
    status: 'todo',
  });

  const record = { identifier, run, stage, taskId: task.id, taskRef: task.identifier ?? task.id, cwd, branch, docs, startedAt: new Date().toISOString() };
  mkdirSync(dirname(runFile(identifier, run)), { recursive: true });
  writeFileSync(runFile(identifier, run), JSON.stringify(record, null, 2));
  return record;
}

/**
 * Loop mode: this round on the issue's task (created on the first round). A coding-kind round
 * gets the review policy and both roles' instructions; a review-kind stage (e.g. a final
 * review mapped to Paperclip) runs as a plain round assigned to its agent.
 */
async function startLoopRound({ s, loop, profile, cwd, prompt, reviewPrompt, identifier, run, stage, branch, projectId }) {
  let issueTask = readIssueTask(identifier);
  if (issueTask) {
    const cur = await api(s, 'GET', `/issues/${issueTask.taskId}`);
    if (!cur || cur.status === 'cancelled') issueTask = null;
  }
  if (!issueTask) {
    const created = await api(s, 'POST', `/companies/${s.companyId}/issues`, {
      title: issueTaskTitle(identifier, prompt),
      description: '(preparing…)',
      projectId,
      status: 'backlog',
      idempotencyKey: `issue-miner:${identifier}:task:${run}`,
    });
    issueTask = { taskId: created.id, taskRef: created.identifier ?? created.id, rounds: 0, approvedOnce: false, reviewedHead: null };
  }
  const coding = !REVIEW_STAGES.has(stage);
  const policy = coding ? loopPolicy(loop, { firstRound: !issueTask.approvedOnce }) : null;
  const withReview = Boolean(policy && reviewPrompt);
  const docs = statePathsIn(withReview ? `${prompt}\n${reviewPrompt}` : prompt).map((path) => ({ path, key: docKeyFor(relative(STATE_DIR, path)) }));
  for (const d of docs) {
    if (!existsSync(d.path)) continue;
    const content = readFileSync(d.path, 'utf8');
    await api(s, 'PUT', `/issues/${issueTask.taskId}/documents/${d.key}`, { title: relative(STATE_DIR, d.path), format: 'markdown', body: content || ' ' });
    d.uploaded = sha(content || ' ');
  }
  // Policy first, then reopen + assign: assigning wakes the agent, and reopening a done task
  // resets its execution state (a fresh review for this round).
  await api(s, 'PATCH', `/issues/${issueTask.taskId}`, { executionPolicy: withReview ? policy : null });
  const cur = await api(s, 'GET', `/issues/${issueTask.taskId}`);
  issueTask.rounds += 1;
  await api(s, 'PATCH', `/issues/${issueTask.taskId}`, {
    description: buildTaskPrompt({ prompt, reviewPrompt: withReview ? reviewPrompt : null, stage, identifier, branch, cwd, docs, setup: s.setup }),
    assigneeAgentId: profile.agentId,
    status: 'todo',
    ...(cur && ['done', 'blocked'].includes(cur.status) ? { reopen: true } : {}),
    comment: `issue-miner round ${issueTask.rounds}: ${stage}${withReview ? ' (then the review stage)' : ''} — run ${run}.`,
  });
  saveIssueTask(identifier, issueTask);

  const record = {
    identifier, run, stage, loop: true, withReview, approval: Boolean(withReview && policy.stages.some((st) => st.type === 'approval')),
    taskId: issueTask.taskId, taskRef: issueTask.taskRef, cwd, branch, docs, startedAt: new Date().toISOString(),
  };
  mkdirSync(dirname(runFile(identifier, run)), { recursive: true });
  writeFileSync(runFile(identifier, run), JSON.stringify(record, null, 2));
  return record;
}

/** One line of a loop task's state, for the log; changes mark progress. */
export function loopSignature(task) {
  const es = task?.executionState;
  return [task?.status, task?.assigneeAgentId ?? task?.assigneeUserId ?? '-', es?.status ?? '-', es?.currentStageType ?? '-', loopRounds(task)].join(' · ');
}

/** Change requests in this round (Paperclip's executionState). */
export function loopRounds(task) {
  const es = task?.executionState ?? {};
  return es.changesRequestedCount ?? (es.lastDecisionOutcome === 'changes_requested' ? 1 : 0);
}

/**
 * Wait for the stage task to end, bring its documents and branch back, return the exit code.
 * Non-zero (blocked, cancelled, timeout, sync failure) hands the issue to the user on-exit.
 */
export async function waitPaperclipStage({ cfg, identifier, run, log = console.log, writeLog = (t) => process.stdout.write(t.endsWith('\n') ? t : `${t}\n`), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const s = settings(cfg);
  const record = JSON.parse(readFileSync(runFile(identifier, run), 'utf8'));
  const deadline = Date.parse(record.startedAt) + s.timeoutMin * 60_000;
  let status = null;
  if (record.loop) {
    const res = await waitLoopRound({ s, cfg, record, deadline, log, sleep });
    if (res.rc !== null) return finishRound(s, record, res.rc, { log, writeLog });
    status = res.status;
  }
  for (;;) {
    const task = await api(s, 'GET', `/issues/${record.taskId}`).catch((e) => { log(`poll failed: ${e.message}`); return null; });
    status = task?.status ?? status;
    if (rcForStatus(status) !== null) break;
    if (Date.now() > deadline) { log(`timed out after ${s.timeoutMin} min (task ${record.taskRef} ${status})`); return 124; }
    await sleep(s.pollSec * 1000);
  }
  log(`task ${record.taskRef} ended: ${status}`);
  return finishRound(s, record, rcForStatus(status), { log, writeLog });
}

/**
 * Loop mode: wait for the round to end. Done (approved) → 0; blocked / cancelled → 1; more
 * change requests than maxRounds → 1 (the loop is stopped, you decide); timeout → 124.
 * Returns { rc } to finish with, or { rc: null, status } (never: kept for symmetry).
 */
async function waitLoopRound({ s, cfg, record, deadline, log, sleep }) {
  const loop = loopSettings(cfg) ?? {};
  let lastSig = null;
  let lastChange = Date.now();
  let watchdogOn = false;
  let approvalNoted = false;
  let nudgedSig = null;
  const dropWatchdog = async () => {
    if (!watchdogOn) return;
    watchdogOn = false;
    await api(s, 'DELETE', `/issues/${record.taskId}/watchdog`).catch((e) => log(`watchdog off: ${e.message}`));
    log('watchdog removed (work moves again)');
  };
  for (;;) {
    const task = await api(s, 'GET', `/issues/${record.taskId}`).catch((e) => { log(`poll failed: ${e.message}`); return null; });
    if (task) {
      const sig = loopSignature(task);
      if (sig !== lastSig) {
        if (lastSig !== null) await dropWatchdog();
        lastSig = sig;
        lastChange = Date.now();
        log(`task ${record.taskRef}: ${sig}`);
      }
      const es = task.executionState;
      if (task.status === 'done') { await dropWatchdog(); return { rc: 0 }; }
      if (task.status === 'blocked' || task.status === 'cancelled') { await dropWatchdog(); return { rc: 1 }; }
      if (es?.currentStageType === 'approval' && !approvalNoted) {
        approvalNoted = true;
        const url = `${s.url}/issues/${record.taskRef}`;
        log(`reviewer approved; waiting for your approval: ${url}`);
        logEvent(record.identifier, 'info', `Paperclip reviewer approved — your approval is needed on ${url}`);
      }
      if (loopRounds(task) > (loop.maxRounds ?? 4)) {
        log(`${loopRounds(task)} change requests (max ${loop.maxRounds ?? 4}): stopping the review loop`);
        await api(s, 'PATCH', `/issues/${record.taskId}`, { executionPolicy: null }).catch((e) => log(`policy off: ${e.message}`));
        await api(s, 'PATCH', `/issues/${record.taskId}`, { status: 'blocked', comment: `issue-miner: stopped after ${loopRounds(task)} review rounds; a person decides next.` }).catch((e) => log(`block: ${e.message}`));
        await dropWatchdog();
        return { rc: 1 };
      }
      // A hand-off to an agent whose wake got lost (seen: the executor's own run is cancelled
      // by the reassignment and the reviewer is never woken): wake it once per hand-off.
      const participant = es?.currentParticipant?.type === 'agent' ? es.currentParticipant.agentId : null;
      if (participant && nudgedSig !== sig && Date.now() - lastChange > (loop.wakeAfterMin ?? 3) * 60_000) {
        nudgedSig = sig;
        const runs = await api(s, 'GET', `/issues/${record.taskId}/runs`).catch(() => []);
        const list = Array.isArray(runs) ? runs : (runs?.runs ?? []);
        const live = list.some((r) => r.agentId === participant && ['queued', 'running'].includes(r.status));
        if (!live) {
          await api(s, 'POST', `/agents/${participant}/wakeup`, {
            source: 'assignment', triggerDetail: 'system', forceFreshSession: false,
            reason: `issue-miner: the ${es.currentStageType} stage of ${record.taskRef} is waiting on you`,
            payload: { issueId: record.taskId },
          }).then(() => log(`${es.currentStageType} participant had no run after the hand-off: woke it`))
            .catch((e) => log(`wake ${es.currentStageType} participant: ${e.message}`));
        }
      }
      // No progress for a while (and not waiting on you): let the watchdog look.
      const waitingOnYou = es?.currentStageType === 'approval';
      if (loop.watchdog && !watchdogOn && !waitingOnYou && Date.now() - lastChange > loop.watchdog.afterMin * 60_000) {
        await api(s, 'PUT', `/issues/${record.taskId}/watchdog`, {
          agentId: loop.watchdog.agentId,
          instructions: loop.watchdog.instructions ?? `issue-miner saw no progress on this round ("${record.stage}") for ${loop.watchdog.afterMin} min. Check whether the stop is legitimate and restore a live path if not.`,
        }).then(() => { watchdogOn = true; log(`no progress for ${loop.watchdog.afterMin} min: watchdog attached`); })
          .catch((e) => log(`watchdog: ${e.message}`));
      }
    }
    if (Date.now() > deadline) { await dropWatchdog(); log(`timed out after ${s.timeoutMin} min (task ${record.taskRef} ${lastSig})`); return { rc: 124 }; }
    await sleep(s.pollSec * 1000);
  }
}

/** After a task (or loop round) ends: run logs, documents and the branch back here. */
async function finishRound(s, record, rcIn, { log, writeLog }) {
  if (rcIn === 124) return 124;
  await copyRunLogs(s, record.taskId, writeLog, record.loop ? record.startedAt : null).catch((e) => log(`run logs: ${e.message}`));

  let rc = rcIn;
  for (const d of record.docs) {
    const doc = await api(s, 'GET', `/issues/${record.taskId}/documents/${d.key}`).catch((e) => { log(`document ${d.key}: ${e.message}`); return null; });
    if (!doc || typeof doc.body !== 'string') continue;
    if (d.uploaded && sha(doc.body) === d.uploaded) continue;
    mkdirSync(dirname(d.path), { recursive: true });
    writeFileSync(d.path, fileContentFromDoc(doc.body, d.path));
    log(`wrote ${relative(STATE_DIR, d.path)} from document ${d.key}`);
  }

  const fetch = git(record.cwd, ['fetch', 'origin', record.branch]);
  const ff = fetch.ok ? git(record.cwd, ['merge', '--ff-only', `origin/${record.branch}`]) : fetch;
  if (!ff.ok) {
    log(`could not bring ${record.branch} back into ${record.cwd}: ${ff.err.split('\n').pop()}`);
    if (rc === 0) rc = 1;
  }
  // An approved coding round: its head is reviewed (issue-miner's own review is skipped on it).
  if (record.loop && record.withReview && rc === 0) {
    const t = readIssueTask(record.identifier);
    if (t) {
      t.reviewedHead = git(record.cwd, ['rev-parse', 'HEAD']).out || null;
      if (record.approval) t.approvedOnce = true;
      saveIssueTask(record.identifier, t);
      log(`review loop approved on ${t.reviewedHead?.slice(0, 7)}`);
    }
  }
  return rc;
}
