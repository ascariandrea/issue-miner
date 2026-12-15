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
// round carries a review policy (the reviewer agent; your review is on the PR after): Paperclip
// runs code → review → changes → review… by itself and the round ends when the task is done
// (approved). Later rounds (fixes from QA, CI, final review) reopen the same task. A watchdog
// is attached only when the task makes no progress for a while (it would wake on every
// hand-off otherwise).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { STATE_DIR } from './config.js';
import { logEvent } from './events.js';
import { getLifecycle, upsertLifecycle } from './lifecycle.js';
import { notify } from './notifier.js';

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

// Pull requests are issue-miner's: it opens them as drafts and marks them ready after its own
// gates (CI, QA, final review). An agent that opened one (as you, ready, with reviewers) skipped them.
const PR_RULE = '- Never open, mark ready, merge, close or comment on a pull request (no `gh pr create/ready/merge/comment`): issue-miner does that after this task, once its own checks pass.';
// A reviewer that handed the task to a person stalled the loop (WER-31): it decides, always.
export const REVIEWER_NO_PERSON_RULE = "- Never reassign the task to a person during review. Put items that need a person under a 'Needs a person' heading; your verdict is always request changes or approve.";
const WOKEN_DONE_RULE = '- If this task is already done when you wake, do nothing: no code, no git, no pull request.';

// Seen costing every run time: partial installs before the full one, and npx in pnpm repos
// (npm refuses a package.json with devEngines: EBADDEVENGINES).
const TOOLING_RULES = [
  '- Install dependencies once, after the setup: one install at the repo root with its lockfile (e.g. `pnpm install --frozen-lockfile`). No partial or filtered installs first.',
  '- In a pnpm repo never use `npx`: run tools with `pnpm exec <bin>` (or `./node_modules/.bin/<bin>`), one-off packages with `pnpm dlx`.',
];

export const TASK_SKILL_SLUG = 'issue-miner-task';

/**
 * The rules every issue-miner task shares (setup, documents, finishing, roles), written once
 * as a Paperclip skill so task descriptions carry only the stage's own instructions.
 */
export function taskSkillMarkdown(setup = []) {
  return [
    '---',
    `name: ${TASK_SKILL_SLUG}`,
    'description: How to work on a Paperclip task created by issue-miner (titles "<ISSUE> · …"): sandbox setup, the branch, task documents, finishing, and the executor and reviewer roles.',
    '---',
    '',
    '# Working on an issue-miner task',
    '',
    'issue-miner runs the stages of a Linear issue (coding, fixing, review…) as Paperclip tasks. The task description names the issue, the round (stage) and the branch, then gives that stage\'s instructions. Earlier rounds are in the comments; the description holds the current ones. Each run may be a fresh sandbox: your work must reach git and the task\'s documents.',
    '',
    '## Setup, before anything else',
    '',
    ...[...setup, null].map((cmd, i) => `${i + 1}. ${cmd ? `\`${cmd}\`` : 'In the repo checkout: `git fetch origin <branch>` (the branch the description names). If you are on the repo\'s default branch (a shared checkout): `git checkout -B <branch> origin/<branch>`. Otherwise Paperclip gave you a branch of your own: stay on it (switching it fails the run) and `git reset --hard origin/<branch>`.'}`),
    '',
    'The stage instructions were written for a local checkout: `<repo checkout>` is your repository working directory.',
    '',
    ...TOOLING_RULES,
    '',
    '## Files are task documents',
    '',
    'Wherever the instructions say `issue document "<key>"`, use the document with that key on THIS task: GET and PUT `/api/issues/<task id>/documents/<key>` (format "markdown"; the body is the exact file content: raw JSON with no code fence for JSON files). The description lists the documents on the task.',
    '',
    '## Always',
    '',
    PR_RULE,
    WOKEN_DONE_RULE,
    '',
    '## If you are the executor (the task is assigned to you to do the work)',
    '',
    '- If the reviewer requested changes (its latest comment, and the findings in the review document), fix exactly those.',
    '- Before you finish: if you changed code, commit, then `git push origin HEAD:<branch>`, even if the instructions say not to (the branch is how the work moves on). Never force-push; if the push is rejected, fetch and rebase first.',
    '- Then mark the task done with a short comment (one PATCH with status "done" and comment). If you cannot do the work, mark it blocked and say why.',
    '',
    '## If you are the reviewer (the review stage woke you)',
    '',
    '- First round: review the branch as the reviewer instructions in the description say. A later round (after you requested changes): check that each finding you asked for is fixed in the new commits, and review those commits; carry over findings that still stand.',
    '- Write the findings where the instructions say, then decide in ONE request: `PATCH /api/issues/<task id>` with both `status` and `comment`.',
    '  - Request changes (status "in_progress") when a finding is blocking or should-fix and the executor can fix it. The comment lists what to fix.',
    '  - Approve (status "done") otherwise; the comment says what you checked and any nit you leave.',
    '- Do not change code yourself.',
    REVIEWER_NO_PERSON_RULE,
    '',
  ].join('\n');
}

/**
 * The task description: the stage prompt with local state paths replaced by document keys and
 * the local worktree path by the agent's checkout. With `viaSkill` the shared rules live in the
 * issue-miner-task skill and the description is short; without it (no skill) they are inline.
 */
export function buildTaskPrompt({ prompt, reviewPrompt = null, stage, identifier, branch, cwd, docs, setup = [], viaSkill = false }) {
  const local = (text) => {
    let out = String(text);
    for (const d of [...docs].sort((a, b) => b.path.length - a.path.length)) out = out.split(d.path).join(`issue document "${d.key}"`);
    if (cwd) out = out.split(cwd).join('<repo checkout>');
    // Any other spelling of the local worktree (relative to the workspace, ../<home>/state/worktrees/…).
    if (identifier) out = out.replace(new RegExp(`[^\\s\`'"(]*state/worktrees/${identifier.replace(/[^\w-]/g, '')}(?:/[\\w.-]*[\\w-])?`, 'g'), '<repo checkout>');
    return out;
  };
  const body = local(prompt);
  const docList = docs.length ? `Documents on this task: ${docs.map((d) => `"${d.key}"${d.uploaded ? ' (provided)' : ''}`).join(', ')}.` : null;
  if (viaSkill) {
    return [
      `issue-miner · ${identifier} · round "${stage}" · branch \`${branch}\`. Follow your \`${TASK_SKILL_SLUG}\` skill (setup, branch, documents, finishing${reviewPrompt ? ', executor and reviewer roles' : ''}). If you do not have that skill, mark this task blocked saying so: issue-miner then sends the rules inline.`,
      ...(docList ? [docList] : []),
      '',
      ...(reviewPrompt ? ['## Executor: this round\'s work', ''] : []),
      body,
      ...(reviewPrompt ? ['', '## Reviewer: how to review this round', '', REVIEWER_NO_PERSON_RULE, '', local(reviewPrompt)] : []),
    ].join('\n');
  }
  const docLines = docs.length
    ? [
        'Files: wherever the instructions say `issue document "<key>"`, use the document with that key on THIS Paperclip task.',
        'Read it with GET and write it with PUT on /api/issues/<this task id>/documents/<key> (format "markdown"; the body is the exact file content: raw JSON with no code fence for JSON files).',
        docList,
      ]
    : [];
  // Setup the agent runs first: the configured commands (paperclip.setup), then the branch.
  const setupLines = [
    'Setup, before anything else:',
    ...[...setup, null].map((cmd, i) => `${i + 1}. ${cmd ? `\`${cmd}\`.` : `In the repo checkout: \`git fetch origin ${branch}\`. If you are on the repo's default branch (a shared checkout): \`git checkout -B ${branch} origin/${branch}\`. Otherwise Paperclip gave you a branch of your own: stay on it (switching it fails the run) and \`git reset --hard origin/${branch}\`.`}`),
    ...TOOLING_RULES,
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
    `- If you changed code: commit, then \`git push origin HEAD:${branch}\`. Push even if the instructions below say not to: the branch is how the next stage gets your work. Never force-push; if the push is rejected, fetch and rebase first.${stage === 'opening-pr' ? ' Opening or updating the pull request follows the instructions below.' : ''}`,
    ...(stage === 'opening-pr' ? [] : [PR_RULE]),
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
    PR_RULE,
    WOKEN_DONE_RULE,
    `- Before you finish: commit, then \`git push origin HEAD:${branch}\` (even if the instructions say not to: the branch is how the work moves on; never force-push, fetch and rebase if rejected). Then mark the task done with a short comment (PATCH status "done" + comment). If you cannot do the work, mark it blocked and say why.`,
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
    REVIEWER_NO_PERSON_RULE,
    PR_RULE,
    WOKEN_DONE_RULE,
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
      for (const chunk of runLogChunks(res?.content)) {
        if (s.skill && SKILL_MISSING_RE.test(chunk)) markTaskSkillUnavailable(s, `run ${runId}`);
        write(chunk);
      }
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
    // Opt-in: Paperclip attaches company skills, but its sandboxed Claude runtime may not load
    // them ("Unknown skill"); the rules are then inlined, which always works.
    skill: pc.skill ?? false,
    apiKey,
  };
}

// A gateway in front of Paperclip down or restarting (Cloudflare 502/530, seen for minutes on
// end), or the network: worth waiting for. Any other status is an answer.
const TRANSIENT_STATUS = new Set([502, 503, 504, 530]);
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
export function isTransient(err) {
  if (err?.transientStatus) return true;
  const code = err?.code ?? err?.cause?.code;
  return /fetch failed/i.test(String(err?.message)) || TRANSIENT_CODES.has(code);
}

/** Backoff between retries of a transient failure: 5 s, 10 s, 20 s, 40 s, then every 60 s. */
export const retryDelayMs = (attempt) => Math.min(60_000, 5_000 * 2 ** attempt);

/**
 * One Paperclip API call. Transient failures (gateway 5xx, network) are retried with backoff
 * for up to s.retryForMs (5 min); the outage is logged once when it starts and once when it
 * ends (s.log). Other errors, and a transient one past the budget, throw.
 */
export async function api(s, method, path, body) {
  const budget = s.retryForMs ?? 300_000;
  const wait = s.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const say = s.log ?? ((m) => console.log(m));
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      const out = await apiOnce(s, method, path, body);
      if (attempt > 0) say(`paperclip reachable again after ${Math.round((Date.now() - started) / 1000)} s (${attempt} retr${attempt === 1 ? 'y' : 'ies'})`);
      return out;
    } catch (err) {
      if (!isTransient(err)) throw err;
      const delay = retryDelayMs(attempt);
      if (Date.now() - started + delay > budget) {
        if (attempt > 0) say(`paperclip still unreachable after ${Math.round((Date.now() - started) / 1000)} s: giving up (${oneLine(err.message)})`);
        throw err;
      }
      if (attempt === 0) say(`paperclip unreachable (${method} ${path}: ${oneLine(err.message).slice(0, 120)}): retrying for up to ${Math.round(budget / 60_000)} min`);
      await wait(delay);
    }
  }
}

async function apiOnce(s, method, path, body) {
  const res = await fetch(`${s.url}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${s.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 404 && method === 'GET') return null;
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`paperclip ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    if (TRANSIENT_STATUS.has(res.status)) err.transientStatus = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/**
 * A remote git call is retried when it failed on the way to GitHub, not on the request: an
 * SSH connection reset or closed during the handshake, a timeout, a dropped HTTP stream. Those
 * fail once and pass a minute later. Wrong credentials, a missing repo or ref fail every time.
 */
const TRANSIENT_GIT = /Connection (?:reset|closed|timed out|refused)|kex_exchange_identification|ssh_exchange_identification|Operation timed out|Broken pipe|early EOF|RPC failed|remote end hung up unexpectedly|Could not resolve host|Failed to connect to|The requested URL returned error: 5\d\d|Could not read from remote repository/i;
const PERMANENT_GIT = /Permission denied|Repository not found|does not appear to be a git repository|couldn't find remote ref|could not find remote ref|Authentication failed|non-fast-forward|\[rejected\]|\[remote rejected\]|pre-receive hook declined/i;
export const transientGitError = (err) => TRANSIENT_GIT.test(String(err ?? '')) && !PERMANENT_GIT.test(String(err ?? ''));
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const stamp = (m) => console.log(`[paperclip ${new Date().toISOString()}] ${m}`);

/** git fetch / push, with up to two retries (after 2 s, then 8 s) on a transient remote error. */
export function gitRemote(cwd, args, { run = git, sleep = sleepSync, delays = [2000, 8000], log = stamp } = {}) {
  let r = run(cwd, args);
  for (let i = 0; !r.ok && i < delays.length && transientGitError(r.err); i += 1) {
    log(`git ${args[0]} failed (${gitWhy(r.err)}); retrying in ${Math.round(delays[i] / 1000)} s`);
    sleep(delays[i]);
    r = run(cwd, args);
  }
  return r;
}

const sha = (text) => createHash('sha1').update(text).digest('hex');
export const runFile = (identifier, run) => resolve(STATE_DIR, 'paperclip', `${identifier}-${run}.json`);

/**
 * Create or update a task document. Updating an existing one (a reused task in loop mode)
 * needs its latest revision id; skipped when the body is already the same.
 */
async function putDoc(s, taskId, key, doc) {
  const cur = await api(s, 'GET', `/issues/${taskId}/documents/${key}`).catch(() => null);
  if (cur?.latestRevisionId && cur.body === doc.body) return;
  await api(s, 'PUT', `/issues/${taskId}/documents/${key}`, cur?.latestRevisionId ? { ...doc, baseRevisionId: cur.latestRevisionId } : doc);
}

const skillFile = () => resolve(STATE_DIR, 'paperclip', 'skill.json');

/**
 * Create or update the issue-miner-task skill (content from paperclip.setup) and attach it to
 * the agents. true when the agents have it; false (and the caller inlines the rules) otherwise.
 * State: state/paperclip/skill.json { skillId, key, hash, agents }.
 */
export async function ensureTaskSkill(s, agentIds) {
  if (!s.skill) return false;
  let st = {};
  try { st = JSON.parse(readFileSync(skillFile(), 'utf8')); } catch { st = {}; }
  // An agent reported it cannot load the skill: inline the rules until the skill changes.
  if (st.unavailable && st.unavailable.hash === sha(taskSkillMarkdown(s.setup))) return false;
  const markdown = taskSkillMarkdown(s.setup);
  const hash = sha(markdown);
  try {
    if (!st.skillId) {
      const list = await api(s, 'GET', `/companies/${s.companyId}/skills`);
      const found = (Array.isArray(list) ? list : []).find((k) => k.slug === TASK_SKILL_SLUG && k.editable !== false);
      if (found) st = { skillId: found.id, key: found.key, hash: null, agents: [] };
      else {
        const created = await api(s, 'POST', `/companies/${s.companyId}/skills`, {
          name: TASK_SKILL_SLUG, slug: TASK_SKILL_SLUG, markdown, sharingScope: 'company',
          description: 'How to work on a task created by issue-miner.', idempotencyKey: `issue-miner:skill:${hash}`,
        });
        if (!created?.id || !created?.key) return false;
        st = { skillId: created.id, key: created.key, hash, agents: [] };
      }
    }
    if (st.hash !== hash) {
      const cur = await api(s, 'GET', `/companies/${s.companyId}/skills/${st.skillId}`);
      await api(s, 'PATCH', `/companies/${s.companyId}/skills/${st.skillId}/files`, { path: 'SKILL.md', content: markdown, expectedVersionId: cur?.currentVersionId ?? null });
      st.hash = hash;
      st.agents = []; // re-sync: agents pin a version
    }
    for (const id of agentIds.filter((a) => a && !st.agents.includes(a))) {
      await api(s, 'POST', `/agents/${id}/skills/sync`, { mode: 'add', desiredSkills: [st.key] });
      st.agents.push(id);
    }
    mkdirSync(dirname(skillFile()), { recursive: true });
    writeFileSync(skillFile(), JSON.stringify(st, null, 2));
    return true;
  } catch {
    return false;
  }
}

/** A run log line saying the agent's runtime does not have the issue-miner-task skill. */
export const SKILL_MISSING_RE = new RegExp(`Unknown skill: [^\\s"]*${TASK_SKILL_SLUG}`);

/** Remember that the skill did not reach the agents: later tasks inline the rules (ensureTaskSkill). */
export function markTaskSkillUnavailable(s, note) {
  let st = {};
  try { st = JSON.parse(readFileSync(skillFile(), 'utf8')); } catch { st = {}; }
  st.unavailable = { hash: sha(taskSkillMarkdown(s.setup)), at: new Date().toISOString(), note };
  mkdirSync(dirname(skillFile()), { recursive: true });
  writeFileSync(skillFile(), JSON.stringify(st, null, 2));
}

/** Loop mode: the issue's one task ({ taskId, taskRef, rounds, reviewedHead }). */
export const taskFile = (identifier) => resolve(STATE_DIR, 'paperclip', `${identifier}.task.json`);
export function readIssueTask(identifier) {
  try { return JSON.parse(readFileSync(taskFile(identifier), 'utf8')); } catch { return null; }
}
export function saveIssueTask(identifier, task) {
  mkdirSync(dirname(taskFile(identifier)), { recursive: true });
  writeFileSync(taskFile(identifier), JSON.stringify(task, null, 2));
}

const REVIEW_STAGES = new Set(['reviewing', 're-reviewing', 'final-reviewing']);

/**
 * `paperclip.loop`, normalized, or null (one task per stage, as before):
 *   reviewer   agent profile name (or agent id) of the review stage
 *   maxRounds  change requests after which issue-miner stops the loop and asks you (4)
 *   timeoutMin how long a waiter waits on a round before it stops waiting (480)
 *   watchdog   { agent, afterMin (20), instructions }: attached after afterMin without progress
 */
export function loopSettings(cfg) {
  const l = cfg.paperclip?.loop;
  if (!l) return null;
  const agentId = (ref) => (!ref ? null : cfg.agents?.[ref]?.agentId ?? ref);
  return {
    reviewerAgentId: agentId(l.reviewer),
    maxRounds: l.maxRounds ?? 4,
    // Paperclip may park the next participant's wake (execution_reconciliation_required) when
    // the handing-off run is cancelled by the reassignment: wake it soon after a hand-off.
    wakeAfterMin: l.wakeAfterMin ?? 0.5,
    blockedRetries: l.blockedRetries ?? 2,
    // A whole review loop (several code → review rounds) outlasts a single stage's 240 min.
    timeoutMin: l.timeoutMin ?? 480,
    watchdog: l.watchdog?.agent
      ? { agentId: agentId(l.watchdog.agent), afterMin: l.watchdog.afterMin ?? 20, instructions: l.watchdog.instructions ?? null }
      : null,
  };
}

/**
 * A coding round's execution policy: the reviewer only. No approval stage for you: it would
 * come before the PR exists; you review the PR issue-miner opens after the loop.
 */
export function loopPolicy(loop) {
  if (!loop?.reviewerAgentId) return null;
  return {
    mode: 'normal',
    commentRequired: true,
    stages: [
      { type: 'review', participants: [{ type: 'agent', agentId: loop.reviewerAgentId }] },
    ],
  };
}

/** "<ID> · <title>" for the issue's task, from the stage prompt's "Linear issue <ID>: <title>" line. */
export function issueTaskTitle(identifier, prompt) {
  const m = new RegExp(`Linear issue ${identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (.+)`).exec(String(prompt));
  return `${identifier} · ${(m?.[1] ?? 'issue-miner').trim().slice(0, 180)}`;
}

/** An Error whose message is also the issue's attention line when the stage fails on it. */
function attentionError(msg) {
  const err = new Error(`paperclip backend: ${msg}`);
  err.attention = msg;
  return err;
}

/** The line of git's stderr that says why (not the trailing "hint:" lines). */
export function gitWhy(err) {
  const lines = String(err ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  // "fatal: Could not read from remote repository." says nothing: ssh's own line before it
  // (a reset, a closed connection, a denied key) is the reason.
  const fatal = lines.findIndex((l) => /^fatal: Could not read from remote repository/.test(l));
  const ssh = fatal > 0 ? lines.slice(0, fatal).reverse().find((l) => !/^(hint:|fatal:)/.test(l)) : null;
  if (ssh) return `${ssh}; ${lines[fatal]}`;
  return lines.find((l) => l.startsWith('!'))
    ?? lines.find((l) => /^(error|fatal):/.test(l) && !/failed to push some refs/.test(l))
    ?? lines.find((l) => !/^(hint:|To )/.test(l) && !/failed to push some refs/.test(l))
    ?? lines.pop() ?? 'no output';
}

/**
 * Before a round: the agent checks out the branch from origin, so origin must have the local
 * work, and the local branch must have the agent's. After a fetch:
 *   - same head: nothing to do (a fix round after red checks: the repo's pre-push hook would
 *     refuse to push the very tree the round is meant to fix);
 *   - local behind origin (an earlier remote round pushed more): fast-forward, no push;
 *   - local ahead (or origin has no branch yet): push, a fast-forward;
 *   - diverged: stop. Never a force-push: a person reconciles the two.
 */
export function syncBranch(cwd, branch, identifier) {
  const fetch = gitRemote(cwd, ['fetch', '-q', 'origin', branch]);
  // A branch origin does not have yet is fine (first round); any other fetch error is not:
  // comparing with a stale origin ref is how a push races the agent.
  if (!fetch.ok && !/couldn't find remote ref|could not find remote ref/i.test(fetch.err)) {
    throw attentionError(`could not fetch ${branch} from origin before the round (${gitWhy(fetch.err)}). Check the network/credentials in ${cwd}, then \`issue-miner start ${identifier}\`.`);
  }
  const head = git(cwd, ['rev-parse', 'HEAD']).out;
  const remote = fetch.ok ? git(cwd, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${branch}`]).out : '';
  if (remote && remote === head) return 'same';
  if (remote && git(cwd, ['merge-base', '--is-ancestor', head, remote]).ok) {
    const ff = git(cwd, ['merge', '--ff-only', '-q', remote]);
    if (!ff.ok) throw attentionError(`${branch} is behind origin (${head.slice(0, 7)} → ${remote.slice(0, 7)}) and the worktree could not fast-forward (${gitWhy(ff.err)}). Commit or stash the local changes in ${cwd}, then \`issue-miner start ${identifier}\`.`);
    return 'fast-forwarded';
  }
  if (remote && !git(cwd, ['merge-base', '--is-ancestor', remote, head]).ok) {
    throw attentionError(`${branch} has diverged from origin (local ${head.slice(0, 7)}, origin ${remote.slice(0, 7)}): both have commits the other lacks. issue-miner never force-pushes: reconcile the branch in ${cwd} (e.g. \`git pull --rebase origin ${branch}\`), push it, then \`issue-miner start ${identifier}\`.`);
  }
  const push = gitRemote(cwd, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
  if (!push.ok) throw attentionError(`git push ${branch} failed: ${gitWhy(push.err)}. Fix it in ${cwd}, push, then \`issue-miner start ${identifier}\`.`);
  return 'pushed';
}

/** Statuses of a task an agent is (or will be) working on: a round on it is still live. */
const LIVE = new Set(['todo', 'in_progress', 'in_review']);

/** The issue's latest Paperclip run record (any stage), or null. */
export function latestRunRecord(identifier) {
  const dir = resolve(STATE_DIR, 'paperclip');
  let names = [];
  try { names = readdirSync(dir); } catch { return null; }
  const prefix = `${identifier}-`;
  let best = null;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json') || name.slice(prefix.length, -5).includes('.')) continue;
    let rec;
    try { rec = JSON.parse(readFileSync(resolve(dir, name), 'utf8')); } catch { continue; }
    if (rec?.identifier !== identifier || !rec.taskId || !rec.startedAt) continue;
    if (!best || Date.parse(rec.startedAt) > Date.parse(best.startedAt)) best = rec;
  }
  return best;
}

/**
 * The live round a new start of `stage` should wait on instead of starting another: the
 * issue's latest run, of the same stage (and, in loop mode, on the issue's task), whose task
 * an agent still works on. null otherwise (none, done, blocked, cancelled, another stage).
 */
async function liveRound(s, { identifier, run, stage, loop }) {
  const prev = latestRunRecord(identifier);
  if (!prev || prev.run === run || prev.stage !== stage || Boolean(prev.loop) !== loop) return null;
  if (loop && readIssueTask(identifier)?.taskId !== prev.taskId) return null;
  const cur = await api(s, 'GET', `/issues/${prev.taskId}`);
  if (!cur || !LIVE.has(cur.status)) return null;
  return { prev, status: loop ? loopSignature(cur) : cur.status };
}

/** Why a stage failed, for the issue's attention line (state/paperclip/<ID>-<run>.attention.json). */
const attentionFile = (identifier, run) => resolve(STATE_DIR, 'paperclip', `${identifier}-${run}.attention.json`);
export function setRunAttention(identifier, run, attention) {
  mkdirSync(dirname(attentionFile(identifier, run)), { recursive: true });
  writeFileSync(attentionFile(identifier, run), JSON.stringify({ attention, at: new Date().toISOString() }, null, 2));
}
export function readRunAttention(identifier, run) {
  if (!identifier || !run) return null;
  try { return JSON.parse(readFileSync(attentionFile(identifier, run), 'utf8')).attention ?? null; } catch { return null; }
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

  const loop = loopSettings(cfg);
  // An earlier round of this stage still runs on Paperclip (its waiter timed out or died): wait
  // on it again. A new round would reassign a task mid-review, and pushing would race the agent.
  const live = await liveRound(s, { identifier, run, stage, loop: Boolean(loop) });
  if (live) {
    const record = { ...live.prev, run, reattachedFrom: live.prev.run, reattachedStatus: live.status, cwd, waitFrom: new Date().toISOString() };
    delete record.attention;
    mkdirSync(dirname(runFile(identifier, run)), { recursive: true });
    writeFileSync(runFile(identifier, run), JSON.stringify(record, null, 2));
    return record;
  }

  syncBranch(cwd, branch, identifier);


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
    await putDoc(s, task.id, d.key, { title: relative(STATE_DIR, d.path), format: 'markdown', body: content || ' ' });
    d.uploaded = sha(content || ' ');
  }
  // Description and assignee last: assigning wakes the agent, and it must find its inputs.
  await api(s, 'PATCH', `/issues/${task.id}`, {
    description: buildTaskPrompt({ prompt, stage, identifier, branch, cwd, docs, setup: s.setup, viaSkill: await ensureTaskSkill(s, [profile.agentId]) }),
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
  let replaced = null;
  let wasBlocked = null;
  if (issueTask) {
    const cur = await api(s, 'GET', `/issues/${issueTask.taskId}`);
    // Cancelled (or gone): Paperclip restores a cancelled task only through its own flow, so
    // the issue gets a fresh task; its reviewed head no longer stands.
    if (!cur || cur.status === 'cancelled') {
      replaced = { taskRef: issueTask.taskRef, why: cur ? 'cancelled' : 'gone', maxRounds: issueTask.maxRounds };
      issueTask = null;
    } else if (cur.status === 'blocked') {
      // Why it stopped, for the reopen comment: the agent reads it with the new instructions.
      const prev = latestRunRecord(identifier);
      wasBlocked = await blockedReason(s, { taskId: issueTask.taskId, startedAt: prev?.taskId === issueTask.taskId ? prev.startedAt : null })
        .then((w) => w.text).catch(() => null);
    }
  }
  if (!issueTask) {
    const created = await api(s, 'POST', `/companies/${s.companyId}/issues`, {
      title: issueTaskTitle(identifier, prompt),
      description: '(preparing…)',
      projectId,
      status: 'backlog',
      idempotencyKey: `issue-miner:${identifier}:task:${run}`,
    });
    issueTask = { taskId: created.id, taskRef: created.identifier ?? created.id, rounds: 0, reviewedHead: null, ...(replaced?.maxRounds ? { maxRounds: replaced.maxRounds } : {}) };
  }
  const coding = !REVIEW_STAGES.has(stage);
  const policy = coding ? loopPolicy(loop) : null;
  const withReview = Boolean(policy && reviewPrompt);
  const docs = statePathsIn(withReview ? `${prompt}\n${reviewPrompt}` : prompt).map((path) => ({ path, key: docKeyFor(relative(STATE_DIR, path)) }));
  for (const d of docs) {
    if (!existsSync(d.path)) continue;
    const content = readFileSync(d.path, 'utf8');
    await putDoc(s, issueTask.taskId, d.key, { title: relative(STATE_DIR, d.path), format: 'markdown', body: content || ' ' });
    d.uploaded = sha(content || ' ');
  }
  // Policy first, then reopen + assign: assigning wakes the agent, and reopening a done task
  // resets its execution state (a fresh review for this round).
  await api(s, 'PATCH', `/issues/${issueTask.taskId}`, { executionPolicy: withReview ? policy : null });
  const cur = await api(s, 'GET', `/issues/${issueTask.taskId}`);
  issueTask.rounds += 1;
  const slug = repoSlugFromRemote(git(cwd, ['remote', 'get-url', 'origin']).out);
  const base = git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).out.replace(/^origin\//, '') || 'main';
  const compare = slug ? `https://github.com/${slug}/compare/${base}...${branch}` : null;
  const blocked = cur?.status === 'blocked';
  const comment = [
    `issue-miner round ${issueTask.rounds}: ${stage}${withReview ? ' (then the review stage)' : ''} — run ${run}.${compare ? ` Changes so far: ${compare}` : ''}`,
    ...(blocked ? [`Reopened from blocked${wasBlocked ? ` (the last round stopped on: ${wasBlocked})` : ''}. The description now holds this round's instructions, with the Linear issue as it is now (its latest comments included): read them again before you start.`] : []),
    ...(replaced ? [`Continues ${replaced.taskRef} (${replaced.why}); its comments hold the earlier rounds.`] : []),
  ].join('\n\n');
  const reopenPatch = {
    description: buildTaskPrompt({ prompt, reviewPrompt: withReview ? reviewPrompt : null, stage, identifier, branch, cwd, docs, setup: s.setup, viaSkill: await ensureTaskSkill(s, [profile.agentId, withReview ? loop.reviewerAgentId : null]) }),
    assigneeAgentId: profile.agentId,
    status: 'todo',
    ...(cur && ['done', 'blocked'].includes(cur.status) ? { reopen: true } : {}),
    comment,
  };
  try {
    await api(s, 'PATCH', `/issues/${issueTask.taskId}`, reopenPatch);
  } catch (e) {
    // Paperclip keeps a task blocked while other tasks block it (first-class blockers).
    if (blocked && /unresolved blockers/i.test(e.message)) {
      throw attentionError(`Paperclip task ${issueTask.taskRef} is blocked by other Paperclip tasks (unresolved blockers), so it cannot be reopened. Resolve or unlink them on Paperclip, then \`issue-miner start ${identifier}\`.`);
    }
    throw e;
  }
  if (blocked) {
    // A blocked task must really be back to todo before the waiter looks: seen at once
    // re-blocked (the waiter then ended the round in 2 s). Once more with resume intent (the
    // follow-up Paperclip's API takes on a blocked task; it wakes the assignee too).
    const after = await api(s, 'GET', `/issues/${issueTask.taskId}`).catch(() => null);
    if (after?.status === 'blocked') {
      await api(s, 'PATCH', `/issues/${issueTask.taskId}`, { status: 'todo', resume: true, comment: `issue-miner: reopening ${issueTask.taskRef} for round ${issueTask.rounds} (it was still blocked).` });
      const again = await api(s, 'GET', `/issues/${issueTask.taskId}`).catch(() => null);
      if (again?.status === 'blocked') {
        throw attentionError(`Paperclip keeps task ${issueTask.taskRef} blocked: reopening it for round ${issueTask.rounds} (${stage}) did not stick${wasBlocked ? ` (it stopped on: ${wasBlocked})` : ''}. Look at it on Paperclip, unblock it there, then \`issue-miner start ${identifier}\`.`);
      }
    }
  }
  saveIssueTask(identifier, issueTask);

  const record = {
    identifier, run, stage, loop: true, withReview,
    taskId: issueTask.taskId, taskRef: issueTask.taskRef, cwd, branch, docs, startedAt: new Date().toISOString(),
    ...(replaced ? { replaced } : {}), ...(blocked ? { reopenedFrom: 'blocked' } : {}),
  };
  mkdirSync(dirname(runFile(identifier, run)), { recursive: true });
  writeFileSync(runFile(identifier, run), JSON.stringify(record, null, 2));
  return record;
}

/**
 * The reviewer's verdict on an approved round, kept for issue-miner's (skipped) review stage:
 * the review document's leftovers (nits, needs-human) when the reviewer wrote it this round,
 * else a clean review. Approved means nothing blocking or should-fix is left.
 */
async function approvedReview(s, record) {
  const key = docKeyFor(`reviews/${record.identifier}.json`);
  const doc = await api(s, 'GET', `/issues/${record.taskId}/documents/${key}`).catch(() => null);
  let found = null;
  if (doc?.body && (!doc.updatedAt || Date.parse(doc.updatedAt) >= Date.parse(record.startedAt)) && doc.updatedByAgentId) {
    try { found = JSON.parse(fileContentFromDoc(doc.body, '.json')); } catch { found = null; }
  }
  const left = (found?.issues ?? []).filter((i) => i?.needsHuman || !['blocking', 'should-fix'].includes(i?.severity));
  return {
    summary: `Approved by the Paperclip review loop${found?.summary ? `: ${found.summary}` : '.'}`,
    issues: left,
  };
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
  const s = { ...settings(cfg), log, sleep };
  const record = JSON.parse(readFileSync(runFile(identifier, run), 'utf8'));
  // From this waiter's start, not the round's: a reattached waiter gets its full time.
  const timeoutMin = record.loop ? (loopSettings(cfg)?.timeoutMin ?? s.timeoutMin) : s.timeoutMin;
  const deadline = Date.now() + timeoutMin * 60_000;
  const timedOut = (state) => {
    log(`timed out after ${timeoutMin} min (task ${record.taskRef} ${state})`);
    const why = `issue-miner stopped waiting after ${timeoutMin} min, but Paperclip task ${record.taskRef} is still live (${state}): its agents may still finish the round.`;
    const next = `\`issue-miner start ${identifier}\` waits on that round again (no new round, no push); a longer wait: raise ${record.loop ? 'paperclip.loop.timeoutMin' : 'paperclip.timeoutMin'}.`;
    log(`${why} ${next}`);
    setRunAttention(identifier, run, `${why} ${next}`);
    return 124;
  };
  let status = null;
  if (record.loop) {
    const res = await waitLoopRound({ s, cfg, record, deadline, log, sleep });
    if (res.rc === 124) return timedOut(res.state);
    if (res.rc !== null) return finishRound(s, record, res.rc, { log, writeLog });
    status = res.status;
  }
  for (;;) {
    const task = await api(s, 'GET', `/issues/${record.taskId}`).catch((e) => { log(`poll failed: ${e.message}`); return null; });
    status = task?.status ?? status;
    if (rcForStatus(status) !== null) break;
    if (Date.now() > deadline) return timedOut(status ?? 'status unknown');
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
/** The agents profile whose agentId is `id` (its name), or the id itself. */
function agentProfileName(cfg, id) {
  if (!id) return null;
  return Object.entries(cfg?.agents ?? {}).find(([, p]) => p?.agentId === id)?.[0] ?? `agent ${String(id).slice(0, 8)}`;
}

async function waitLoopRound({ s, cfg, record, deadline, log, sleep }) {
  const loop = loopSettings(cfg) ?? {};
  let lastSig = null;
  let lastChange = Date.now();
  let watchdogOn = false;
  let nudgedSig = null;
  let retriedBlocks = 0;
  // Hand-offs: the participant (or status) changed. Timed separately from lastSig, which a
  // change request counter also moves.
  let lastHandoff = null;
  let handoffAt = Date.now();
  let personSig = null;
  let lastHolder = null;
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
      // Paperclip can leave a person as the stage's participant after the task went back to an
      // agent (a person answered and reassigned it): then the agent holds it, nobody waits on a person.
      const cp0 = es?.currentParticipant;
      const cp = cp0?.type === 'user' && task.assigneeAgentId && !task.assigneeUserId ? { type: 'agent', agentId: task.assigneeAgentId } : cp0;
      const handoff = [task.status, cp?.type ?? '-', cp?.agentId ?? cp?.userId ?? '-'].join(' · ');
      if (handoff !== lastHandoff) {
        lastHandoff = handoff; handoffAt = Date.now();
        // Who holds the task now, for the activity feed (`issue-miner town` moves the agent at the desk).
        const holder = cp?.type === 'user' ? 'person' : agentProfileName(cfg, cp?.agentId ?? task.assigneeAgentId);
        if (holder && holder !== lastHolder && !['done', 'cancelled'].includes(task.status)) {
          lastHolder = holder;
          logEvent(record.identifier, 'info', `Paperclip: ${record.taskRef} is with ${holder === 'person' ? 'a person' : holder}`, { handoff: holder });
        }
      }
      if (personSig && cp?.type !== 'user') { personSig = null; await clearPersonWait(record, log); }
      if (task.status === 'done') { await dropWatchdog(); return { rc: 0 }; }
      if (task.status === 'cancelled') { await dropWatchdog(); return { rc: 1 }; }
      if (task.status === 'blocked') {
        // An agent's own "blocked" (it commented this round) ends the round. Paperclip also blocks
        // a task whose runs fail to start (recovery: setup_failed, a lost workspace): retry that.
        const why = await blockedReason(s, record).catch((e) => ({ byAgent: false, text: `could not read why: ${e.message}` }));
        if (why.byAgent || retriedBlocks >= (loop.blockedRetries ?? 2)) {
          log(`task ${record.taskRef} blocked${why.byAgent ? ' by the agent' : ` (after ${retriedBlocks} retries)`}: ${why.text}`);
          await dropWatchdog();
          return { rc: 1 };
        }
        retriedBlocks += 1;
        log(`task ${record.taskRef} blocked by Paperclip, not the agent (${why.text}): back to todo, retry ${retriedBlocks}`);
        await api(s, 'PATCH', `/issues/${record.taskId}`, { status: 'todo', comment: `issue-miner: Paperclip blocked this task without a word from the agent (${why.text}); retrying.` }).catch((e) => log(`unblock: ${e.message}`));
        if (task.assigneeAgentId) {
          await api(s, 'POST', `/agents/${task.assigneeAgentId}/wakeup`, {
            source: 'assignment', triggerDetail: 'system', forceFreshSession: true,
            reason: `issue-miner: retry ${record.taskRef} after Paperclip blocked it`, payload: { issueId: record.taskId },
          }).catch((e) => log(`wake: ${e.message}`));
        }
        lastSig = null;
        await sleep(s.pollSec * 1000);
        continue;
      }
      // Per issue, re-read on every poll: `paperclip-reattach <ID> --max-rounds N` raises it on a live round.
      const maxRounds = readIssueTask(record.identifier)?.maxRounds ?? loop.maxRounds ?? 4;
      if (loopRounds(task) > maxRounds) {
        log(`${loopRounds(task)} change requests (max ${maxRounds}): stopping the review loop`);
        await api(s, 'PATCH', `/issues/${record.taskId}`, { executionPolicy: null }).catch((e) => log(`policy off: ${e.message}`));
        await api(s, 'PATCH', `/issues/${record.taskId}`, { status: 'blocked', comment: `issue-miner: stopped after ${loopRounds(task)} review rounds; a person decides next.` }).catch((e) => log(`block: ${e.message}`));
        await dropWatchdog();
        return { rc: 1 };
      }
      // A hand-off to an agent whose wake got lost (seen: the executor's own run is cancelled
      // by the reassignment and the reviewer is never woken): wake it once per hand-off.
      // A person is the participant (e.g. a reviewer handed it to a human): say so at once, once
      // per hand-off; that wait is not "no progress" (no watchdog).
      if (cp?.type === 'user') {
        if (personSig !== handoff) {
          personSig = handoff;
          await raisePersonWait(s, record, log);
        }
        await dropWatchdog();
        lastChange = Date.now();
        if (Date.now() > deadline) return { rc: 124, state: lastSig ?? 'status unknown' };
        await sleep(s.pollSec * 1000);
        continue;
      }
      const participant = cp?.type === 'agent' ? cp.agentId : null;
      const handoffKey = `${sig} · ${handoff}`;
      if (participant && nudgedSig !== handoffKey && Date.now() - handoffAt >= (loop.wakeAfterMin ?? 0.5) * 60_000) {
        nudgedSig = handoffKey;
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
      if (loop.watchdog && !watchdogOn && Date.now() - lastChange > loop.watchdog.afterMin * 60_000) {
        await api(s, 'PUT', `/issues/${record.taskId}/watchdog`, {
          agentId: loop.watchdog.agentId,
          instructions: loop.watchdog.instructions ?? `issue-miner saw no progress on this round ("${record.stage}") for ${loop.watchdog.afterMin} min. Check whether the stop is legitimate and restore a live path if not.`,
        }).then(() => { watchdogOn = true; log(`no progress for ${loop.watchdog.afterMin} min: watchdog attached`); })
          .catch((e) => log(`watchdog: ${e.message}`));
      }
    }
    if (Date.now() > deadline) { await dropWatchdog(); return { rc: 124, state: lastSig ?? 'status unknown' }; }
    await sleep(s.pollSec * 1000);
  }
}

/**
 * A loop round waits on a person in Paperclip: the attention line (task link, the latest
 * comment) in the events, and on the issue while its lifecycle exists.
 */
async function raisePersonWait(s, record, log) {
  const raw = await api(s, 'GET', `/issues/${record.taskId}/comments`).catch(() => null);
  const last = (Array.isArray(raw) ? raw : (raw?.items ?? raw?.comments ?? []))
    .filter((c) => !PAPERCLIP_NOTE_RE.test(String(c?.body ?? '')))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).pop();
  const excerpt = last ? oneLine(last.body).slice(0, 200) : 'no comment';
  const msg = `${record.taskRef} is waiting on you in Paperclip: ${s.url}/issues/${record.taskRef} - ${excerpt}`;
  log(msg);
  logEvent(record.identifier, 'attention', msg);
  if (getLifecycle(record.identifier)) {
    upsertLifecycle(record.identifier, { attention: msg });
    notify({ title: `issue-miner: ${record.identifier} needs you`, message: msg });
  }
}

/** The person handed the round back: the attention line goes (the round goes on). */
async function clearPersonWait(record, log) {
  log(`${record.taskRef} no longer waits on a person`);
  const lc = getLifecycle(record.identifier);
  if (lc?.attention?.includes(`${record.taskRef} is waiting on you in Paperclip`)) upsertLifecycle(record.identifier, { attention: null });
}

/**
 * Why a loop task is blocked this round: { byAgent, text }. byAgent when an agent commented
 * since the round started (its own decision, the comment says why); else the latest failed
 * run's error (Paperclip's recovery blocks a task whose runs cannot start).
 */
export async function blockedReason(s, record) {
  const since = Date.parse(record.startedAt ?? 0) || 0;
  const raw = await api(s, 'GET', `/issues/${record.taskId}/comments`);
  const comments = (Array.isArray(raw) ? raw : (raw?.items ?? raw?.comments ?? []))
    .filter((c) => Date.parse(c?.createdAt ?? 0) >= since)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  // Who set "blocked": the activity says (Paperclip's recovery acts as "system"). Comments alone
  // mislead: Paperclip posts its own "## Workspace Ready" note under the agent's name.
  const act = await api(s, 'GET', `/issues/${record.taskId}/activity`).catch(() => null);
  const blockedBy = (Array.isArray(act) ? act : (act?.items ?? []))
    .filter((e) => Date.parse(e?.createdAt ?? 0) >= since && e?.details?.status === 'blocked')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).pop();
  const agentSaid = comments.filter((c) => c.authorAgentId && !PAPERCLIP_NOTE_RE.test(String(c.body ?? ''))).pop();
  const byAgent = blockedBy ? blockedBy.actorType === 'agent' : Boolean(agentSaid);
  if (byAgent) return { byAgent: true, text: agentSaid ? oneLine(agentSaid.body) : 'no comment' };
  const cause = blockedBy?.details?.recoveryCause;
  const runs = await api(s, 'GET', `/issues/${record.taskId}/runs`).catch(() => []);
  const failed = (Array.isArray(runs) ? runs : (runs?.runs ?? runs?.items ?? []))
    .filter((r) => r?.status === 'failed' && Date.parse(r?.createdAt ?? 0) >= since)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).pop();
  if (failed) {
    const detail = await api(s, 'GET', `/heartbeat-runs/${failed.runId ?? failed.id}`).catch(() => null);
    const code = detail?.errorCode ?? failed.errorCode ?? failed.error;
    const msg = detail?.error ?? '';
    return { byAgent: false, text: [cause && cause !== code ? cause : null, code, msg].filter(Boolean).join(': ') || 'a run failed' };
  }
  if (cause) return { byAgent: false, text: cause };
  const sys = comments.filter((c) => !c.authorAgentId && !c.authorUserId).pop();
  return { byAgent: false, text: sys ? oneLine(sys.body) : 'no reason given' };
}

// Notes Paperclip itself posts under the agent's name.
const PAPERCLIP_NOTE_RE = /^\s*## Workspace (Ready|Released|Restored)\b/;

const oneLine = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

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

  // The round's working dir may be gone (a removed tree): its branch is on origin all the same.
  const cwdOk = Boolean(record.cwd && existsSync(record.cwd));
  if (!cwdOk) log(`${record.cwd ?? 'the round\'s working dir'} is gone: ${record.branch} not brought back locally (it is on origin)`);
  const fetch = cwdOk ? gitRemote(record.cwd, ['fetch', 'origin', record.branch], { log }) : { ok: false, err: 'no working dir' };
  const ff = fetch.ok ? git(record.cwd, ['merge', '--ff-only', `origin/${record.branch}`]) : fetch;
  if (cwdOk && !ff.ok) {
    log(`could not bring ${record.branch} back into ${record.cwd}: ${ff.err.split('\n').pop()}`);
    if (rc === 0) rc = 1;
  }
  // An approved coding round: its head is reviewed (issue-miner's own review is skipped on it).
  if (record.loop && record.withReview && rc === 0) {
    const t = readIssueTask(record.identifier);
    if (t) {
      // The pushed head the reviewer approved, not the working dir's HEAD (which can sit on
      // another branch, e.g. main after a workspace restore).
      t.reviewedHead = fetch.ok ? (git(record.cwd, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${record.branch}`]).out || null) : null;
      t.review = await approvedReview(s, record).catch((e) => { log(`approved review: ${e.message}`); return null; });
      saveIssueTask(record.identifier, t);
      log(`review loop approved on ${t.reviewedHead?.slice(0, 7)}`);
    }
  }
  return rc;
}
