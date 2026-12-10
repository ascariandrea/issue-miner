import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { WORKSPACE_ROOT, STATE_DIR, GITHUB_OWNER } from './config.js';
import { writeJsonAtomic, withLock } from './fsutil.js';
import { gh } from './gh.js';
import { logEvent } from './events.js';
import { issueCost, formatCost } from './costs.js';
import { latestLog, sessionResultText } from './session-log.js';
import { liveSession } from './active.js';

/**
 * One-off jobs on a GitHub PR that has no Linear issue tracked by issue-miner
 * (e.g. a PR opened by another Claude session):
 *
 *   review — a fresh headless session reviews the PR (in a detached worktree on
 *            the PR head when the repo is checked out under the workspace root) and writes
 *            state/jobs/<id>.review.json
 *   qa     — a briefing session resolves the target + writes the brief, then
 *            run.sh runs detached, like the lifecycle's qa-briefing → qa-running
 *
 * A job never touches Linear and never enters the issue lifecycle. It is
 * finished by the same callbacks as the lifecycle (`on-exit`, `qa-done`),
 * dispatched on the `job-` id prefix.
 *
 *   state/jobs/<id>.json  { id, kind, phase, state, pr, options, result, … }
 *   state: running | done | failed
 */

const JOBS_DIR = resolve(STATE_DIR, 'jobs');
export const JOB_PREFIX = 'job-';
export const FINISHED = new Set(['done', 'failed']);

function ensureDir() {
  if (!existsSync(JOBS_DIR)) mkdirSync(JOBS_DIR, { recursive: true });
}

export function isJobId(id) {
  return typeof id === 'string' && id.startsWith(JOB_PREFIX);
}

function jobPath(id) {
  ensureDir();
  return resolve(JOBS_DIR, `${id}.json`);
}

export function jobReviewPath(id) {
  ensureDir();
  return resolve(JOBS_DIR, `${id}.review.json`);
}

export function getJob(id) {
  const p = jobPath(id);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

export function updateJob(id, patch) {
  const p = jobPath(id);
  return withLock(p, () => {
    const next = { ...(getJob(id) ?? {}), ...patch, updatedAt: new Date().toISOString() };
    writeJsonAtomic(p, next);
    return next;
  });
}

export function listJobs() {
  ensureDir();
  return readdirSync(JOBS_DIR)
    .filter((f) => f.startsWith(JOB_PREFIX) && f.endsWith('.json') && !f.endsWith('.review.json'))
    .map((f) => getJob(f.slice(0, -'.json'.length)))
    .filter(Boolean)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

/** "job-review-web-812-mh3k2a" — readable, unique, safe as a file / log prefix. */
export function newJobId(kind, pr) {
  const repo = pr.repo.split('/').pop().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return `${JOB_PREFIX}${kind}-${repo}-${pr.number}-${Date.now().toString(36)}`;
}

/** Short label for feeds: "job-review-web-812-mh3k2a" → "review web#812". Other ids unchanged. */
export function displayId(id) {
  const m = /^job-(review|qa)-(.+)-(\d+)-[a-z0-9]+$/.exec(id ?? '');
  return m ? `${m[1]} ${m[2]}#${m[3]}` : String(id ?? '');
}

/**
 * Jobs newest first, runs of the same PR and kind together (displayId): the newest run heads
 * its group, older ones follow with `child: true`; every run has `run` (1 = oldest) and the head
 * `runs` (how many). Groups are ordered
 * by their newest run.
 */
export function groupJobRuns(jobs) {
  const groups = new Map();
  for (const j of [...jobs].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))) {
    const key = displayId(j.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(j);
  }
  return [...groups.values()].flatMap((runs) => runs.map((j, i) => ({ ...j, run: runs.length - i, ...(i ? { child: true } : { child: false, runs: runs.length }) })));
}

/**
 * Feed labels for jobs: displayId(), plus the local start time when several
 * jobs share one ("qa api#772 15:11" / "qa api#772 15:19" for two QA runs of
 * the same PR), with seconds if they started in the same minute.
 * Returns Map<jobId, label>.
 */
export function jobLabels(jobs) {
  const byBase = new Map();
  for (const j of jobs) {
    const base = displayId(j.id);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(j);
  }
  const time = (j, seconds) => new Date(j.createdAt).toLocaleTimeString('en-GB', {
    hour12: false, hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}),
  });
  const labels = new Map();
  for (const [base, group] of byBase) {
    const minutes = group.map((j) => time(j, false));
    for (const [i, j] of group.entries()) {
      if (group.length === 1) { labels.set(j.id, base); continue; }
      const clash = minutes.filter((m) => m === minutes[i]).length > 1;
      labels.set(j.id, `${base} ${time(j, clash)}`);
    }
  }
  return labels;
}

/** PR URL | owner/repo#N | repo#N (owner from config `githubOwner`; null without one). */
export function parsePrRef(ref) {
  const s = String(ref ?? '').trim();
  let m = s.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (m) return { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
  m = s.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  if (m) return { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
  m = s.match(/^([\w.-]+)#(\d+)$/);
  if (m && GITHUB_OWNER) return { repo: `${GITHUB_OWNER}/${m[1]}`, number: Number(m[2]) };
  return null;
}

const LINEAR_ID_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/;

/** PR metadata from GitHub. Throws when gh cannot see the PR. */
export function fetchPr(ref) {
  const parsed = parsePrRef(ref);
  if (!parsed) throw new Error(`not a PR reference: "${ref}" (use a PR URL, owner/repo#N, or repo#N with githubOwner set in config.json)`);
  const res = gh(['pr', 'view', String(parsed.number), '--repo', parsed.repo,
    '--json', 'url,number,title,body,state,author,headRefName,headRefOid,baseRefName,isDraft']);
  if (res.status !== 0) throw new Error(`gh pr view ${parsed.repo}#${parsed.number} failed: ${(res.stderr || '').trim()}`);
  const pr = JSON.parse(res.stdout);
  const linearId = `${pr.title ?? ''} ${pr.headRefName ?? ''}`.toUpperCase().match(LINEAR_ID_RE)?.[1]
    ?? (pr.body ?? '').match(LINEAR_ID_RE)?.[1] ?? null;
  return {
    repo: parsed.repo,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    body: pr.body ?? '',
    state: pr.state,
    author: pr.author?.login ?? '',
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    baseRefName: pr.baseRefName,
    isDraft: Boolean(pr.isDraft),
    linearId,
  };
}

function git(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

/**
 * The local checkout of a GitHub repo among the workspace root's top-level dirs: origin
 * URL ending in /<repo>(.git), else a dir named like the repo.
 */
export function findLocalRepo(repo) {
  const name = repo.split('/').pop();
  let byName = null;
  for (const ent of readdirSync(WORKSPACE_ROOT, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
    const dir = resolve(WORKSPACE_ROOT, ent.name);
    if (!existsSync(resolve(dir, '.git'))) continue;
    const url = git(dir, ['remote', 'get-url', 'origin']);
    if (url.ok && new RegExp(`[/:]${repo.replace(/[.]/g, '\\.')}(\\.git)?$`, 'i').test(url.out)) return dir;
    if (ent.name === name) byName = dir;
  }
  return byName;
}

/**
 * Detached worktree on the PR head (never a branch: a review job only reads).
 *   <worktrees.root>/<jobId>/<repo-name>
 */
export function ensurePrWorktree(job, { root }) {
  const repoDir = findLocalRepo(job.pr.repo);
  if (!repoDir) throw new Error(`no checkout of ${job.pr.repo} under ${WORKSPACE_ROOT}`);
  const worktreePath = resolve(root, job.id, basename(repoDir));
  if (existsSync(worktreePath)) return { repoTop: repoDir, worktreePath };
  mkdirSync(resolve(root, job.id), { recursive: true });
  git(repoDir, ['fetch', '--quiet', 'origin', job.pr.baseRefName]);
  let fetched = git(repoDir, ['fetch', '--quiet', 'origin', `pull/${job.pr.number}/head`]);
  if (!fetched.ok) fetched = git(repoDir, ['fetch', '--quiet', 'origin', job.pr.headRefName]);
  if (!fetched.ok) throw new Error(`cannot fetch the PR head: ${fetched.err}`);
  const add = git(repoDir, ['worktree', 'add', '--detach', worktreePath, 'FETCH_HEAD']);
  if (!add.ok) throw new Error(`git worktree add failed: ${add.err}`);
  return { repoTop: repoDir, worktreePath };
}

export function removePrWorktree(job) {
  const wt = job.worktree;
  if (!wt?.repoTop || !wt?.worktreePath || !existsSync(wt.worktreePath)) return { ok: true };
  const res = git(wt.repoTop, ['worktree', 'remove', '--force', wt.worktreePath]);
  return { ok: res.ok, reason: res.err };
}

/** The process a job is waiting on in its current phase. */
export function jobPid(job) {
  if (job.phase === 'qa-running') return job.qa?.pid;
  if (job.phase === 'qa-provisioning') return job.qaEnv?.pid;
  return job.pid;
}

/** A job's process is gone but it never reported back (killed, reboot). */
export function isStale(job) {
  if (FINISHED.has(job.state)) return false;
  const pid = jobPid(job);
  if (!pid) return false;
  try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
}

export function vanishedReason(job) {
  return `the ${job.phase} process vanished without reporting (killed or machine slept)`;
}

/** Mark one unfinished job failed (no-op when it already finished). Returns the job. */
export function failJob(id, reason) {
  const job = getJob(id);
  if (!job || FINISHED.has(job.state)) return job;
  const next = updateJob(id, { state: 'failed', phase: 'finished', result: { reason }, finishedAt: new Date().toISOString() });
  logEvent(id, 'error', `${job.kind} of ${job.pr?.repo}#${job.pr?.number} FAILED: ${reason}`);
  return next;
}

/**
 * Jobs whose process is gone but never reported back (killed, reboot) would
 * stay "running" forever: mark them failed. Waits graceMs once before reaping,
 * since on-exit / qa-done may be finishing right now. Returns the reaped ids.
 */
export async function reapStaleJobs({ graceMs = 1500 } = {}) {
  const stale = listJobs().filter(isStale);
  if (!stale.length) return [];
  if (graceMs) await new Promise((r) => setTimeout(r, graceMs));
  const reaped = [];
  for (const { id } of stale) {
    const job = getJob(id);
    if (!job || !isStale(job)) continue;
    failJob(id, vanishedReason(job));
    reaped.push(id);
  }
  return reaped;
}

/** One plain-text paragraph for a human or another Claude session. */
const COMMENT_URL = /https:\/\/github\.com\/[^\s)>\]]+\/pull\/\d+#issuecomment-\d+/;

/**
 * Where a QA job's PR comment stands, from its posting session (the run's own --comment
 * follow-up, or a later qa-comment): { state: 'pending' | 'posted' | 'failed', session, url? },
 * or null when nothing was asked to post it.
 */
export function commentStatus(job, { log = latestLog, result = sessionResultText, live = liveSession, now = Date.now } = {}) {
  const session = job.commentSession ?? job.result?.commentSession ?? null;
  if (!session) return null;
  if (live(session)) return { state: 'pending', session };
  const path = log(session);
  const text = path ? result(path) : null;
  if (text === null) {
    // Not started yet (no log) a moment after it was launched, or still writing its log.
    const since = Date.parse(job.commentStartedAt ?? job.finishedAt ?? 0);
    return now() - since < 10 * 60_000 ? { state: 'pending', session } : { state: 'failed', session, why: path ? 'the session ended without a result' : 'the session never started' };
  }
  const url = text.match(COMMENT_URL)?.[0] ?? null;
  const saysPosted = /\b(posted|commented)\b/i.test(text) && !/\b(not|never|failed|unable|could ?n[o']t|did ?n[o']t)\b/i.test(text);
  if (url || saysPosted) return { state: 'posted', session, url };
  return { state: 'failed', session, why: text.split('\n')[0].slice(0, 200) };
}

export function describeResult(job, { maxChars = 3500 } = {}) {
  const pr = `${job.pr.repo}#${job.pr.number}`;
  const r = job.result ?? {};
  const lines = [];
  if (job.state === 'failed') {
    lines.push(`${job.kind} of ${pr} FAILED: ${r.reason ?? 'unknown error'}`);
  } else if (job.kind === 'review') {
    lines.push(`review of ${pr} (${job.pr.url}): ${r.verdict}${r.severity ? ` (${r.severity})` : ''} — ${r.summary ?? ''}`);
    for (const i of r.issues ?? []) {
      lines.push(`- ${i.file ?? '?'}${i.line ? `:${i.line}` : ''} — ${i.problem}${i.suggestion ? ` → ${i.suggestion}` : ''}`);
    }
    if (r.posted) lines.push('Findings were also posted on the PR.');
  } else {
    lines.push(`E2E QA of ${pr} (${job.pr.url}): ${r.verdict}${r.reason ? ` — ${r.reason}` : ''}`);
    if (r.report) lines.push(r.report);
    if (r.runDir) lines.push(`Artifacts: ${r.runDir}`);
    if (r.specPrSession) lines.push(`A follow-up session handles the run's output (e.g. a spec PR): \`issue-miner logs ${r.specPrSession}\`.`);
    const c = commentStatus(job);
    if (c) lines.push(`PR comment: ${c.state}${c.url ? ` ${c.url}` : ''}${c.why ? ` (${c.why})` : ''} — \`issue-miner logs ${c.session}\``);
    if (r.agentVerdict) lines.push(`(The agent graded it ${r.agentVerdict}; scenarios blocked by the environment make it BLOCKED, and BLOCKED is never posted.)`);
  }
  if (job.qaEnv?.created) {
    lines.push(`QA env ${job.qaEnv.ns} was created for this job and is left running: delete it${job.qaEnv.deleteHint ? ` with ${job.qaEnv.deleteHint}` : ''} when you are done with it.`);
  }
  const cost = formatCost(issueCost(job.id));
  if (cost) lines.push(`Cost: ${cost} (Claude Code's estimate for the job's sessions)`);
  lines.push(`Job: ${job.id} (result file: ${jobPath(job.id)})`);
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}… (truncated, see the result file)` : text;
}
