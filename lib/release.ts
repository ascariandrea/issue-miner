import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { gh } from './gh.js';

/**
 * After a PR merges: follow it through its deploys (cfg.release).
 *
 * lc.release = {
 *   repo, prUrl, mergeSha, mergedAt, base,
 *   stage,            // current stage name (cfg.release.stages[].name)
 *   phase,            // 'tag' (waiting for a release tag) | 'deploy' | 'monitor'
 *   since,            // when this stage started waiting (deploy timeout)
 *   tag, tagSha,      // trigger "release": the release containing the change
 *   deploy,           // { sha, finishedAt, jobs: [{ name, url }] }
 *   checks,           // this stage's monitoring verdicts [{ at, verdict, summary }]
 *   history,          // finished stages [{ stage, deploy, checks }]
 *   checkedAt,        // last GitHub poll
 * }
 */

const RELEASE_DIR = resolve(STATE_DIR, 'release');

export function releaseCheckPath(identifier) {
  return resolve(RELEASE_DIR, `${identifier}.check.json`);
}

export function releaseFixPath(identifier) {
  return resolve(RELEASE_DIR, `${identifier}.fix.json`);
}

export function ensureReleaseDir() {
  mkdirSync(RELEASE_DIR, { recursive: true });
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function readReleaseCheck(identifier) {
  return readJson(releaseCheckPath(identifier));
}

export function clearReleaseCheck(identifier) {
  rmSync(releaseCheckPath(identifier), { force: true });
}

export const CHECK_VERDICTS = new Set(['ok', 'regression', 'inconclusive']);

/** owner/repo of a GitHub PR URL. */
export function repoOfPr(prUrl) {
  const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/.exec(prUrl ?? '');
  return m ? m[1] : null;
}

/** Whether release tracking applies to this PR's repo. */
export function releaseApplies(cfg, prUrl) {
  if (!cfg.release?.enabled || !cfg.release.stages.length) return false;
  const repo = repoOfPr(prUrl);
  if (!repo) return false;
  return !cfg.release.repos.length || cfg.release.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
}

export function stageConfig(cfg, name) {
  return cfg.release.stages.find((s) => s.name === name) ?? null;
}

export function nextStage(cfg, name) {
  const i = cfg.release.stages.findIndex((s) => s.name === name);
  return i === -1 ? null : cfg.release.stages[i + 1] ?? null;
}

/** The lc.release fields that start waiting for a stage. */
export function enterStage(stage, now = new Date().toISOString()) {
  return {
    stage: stage.name,
    phase: stage.trigger === 'release' ? 'tag' : 'deploy',
    since: now,
    tag: null,
    tagSha: null,
    deploy: null,
    checks: [],
    checksSkipped: false,
    nextCheckAt: null,
  };
}

/** Minutes after a stage's last check before a deploy counts as old: catching up skips its checks. */
export const CATCH_UP_GRACE_MIN = 30;

/**
 * Whether a deploy that finished at `finishedAt` is past its monitoring window (the last of
 * `checksAt` plus CATCH_UP_GRACE_MIN): checking for regressions now would look at the wrong hour.
 */
export function pastChecksWindow(finishedAt, checksAt, now = Date.now()) {
  const lastMin = Math.max(0, ...checksAt);
  return now - Date.parse(finishedAt) > (lastMin + CATCH_UP_GRACE_MIN) * 60_000;
}

function ghJson(args) {
  const res = gh(args);
  if (res.status !== 0) return { error: (res.stderr || res.stdout || '').trim().split('\n').pop() || `gh exited ${res.status}` };
  try { return { data: JSON.parse(res.stdout) }; } catch (err) { return { error: `bad gh output: ${err.message}` }; }
}

/** Merge commit, merge time and base branch of a merged PR. */
export function mergeInfo(prUrl) {
  const r = ghJson(['pr', 'view', prUrl, '--json', 'mergeCommit,mergedAt,baseRefName,state']);
  if (r.error) return { error: r.error };
  const { mergeCommit, mergedAt, baseRefName, state } = r.data;
  if (state !== 'MERGED' || !mergeCommit?.oid) return { error: `PR is ${state?.toLowerCase() ?? 'unknown'}, not merged` };
  return { mergeSha: mergeCommit.oid, mergedAt, base: baseRefName };
}

// Per-process caches: a watch runs for hours and asks the same questions every tick.
const containsCache = new Map();
const jobsCache = new Map();

/** Whether commit `sha` contains commit `base` (base is `sha` or one of its ancestors). */
export function commitContains(repo, base, sha) {
  if (base === sha) return true;
  const key = `${repo}:${base}:${sha}`;
  if (containsCache.has(key)) return containsCache.get(key);
  const r = ghJson(['api', `repos/${repo}/compare/${base}...${sha}`, '--jq', '{status: .status}']);
  if (r.error) return null; // unknown: try again next time
  const yes = r.data.status === 'ahead' || r.data.status === 'identical';
  containsCache.set(key, yes);
  return yes;
}

function runJobs(repo, run) {
  if (jobsCache.has(run.databaseId)) return jobsCache.get(run.databaseId);
  const r = ghJson(['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'jobs']);
  if (r.error) return null;
  const jobs = r.data.jobs ?? [];
  if (run.status === 'completed') jobsCache.set(run.databaseId, jobs);
  return jobs;
}

function patternOf(text) {
  try { return new RegExp(text, 'i'); } catch { return { test: (s) => s.toLowerCase().includes(String(text).toLowerCase()) }; }
}

/**
 * The deploy of `stage` that ships commit `fromSha`: the first commit on `branch` (from
 * `fromSha` on, created after `since`) whose runs have a non-skipped job matching
 * stage.deployJob. A deploy cancelled for a newer one (concurrency) is skipped over.
 *
 * Returns { status: 'pending' | 'running' | 'success' | 'failure' | 'error', sha?, jobs?, finishedAt?, reason? }.
 */
export function findDeploy({ repo, branch, fromSha, since, stage }) {
  const sinceDay = new Date(new Date(since).getTime() - 10 * 60_000).toISOString().slice(0, 19);
  const list = ghJson(['run', 'list', '--repo', repo, '--branch', branch, '--created', `>=${sinceDay}`, '-L', '60',
    '--json', 'databaseId,headSha,status,conclusion,workflowName,createdAt,url']);
  if (list.error) return { status: 'error', reason: list.error };
  const pattern = patternOf(stage.deployJob);
  const runs = list.data
    .filter((r) => !stage.workflows.length || stage.workflows.includes(r.workflowName))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const shas = [...new Set(runs.map((r) => r.headSha))];
  // The change's own commit first, then later ones (oldest first).
  shas.sort((a, b) => (a === fromSha ? -1 : b === fromSha ? 1 : 0));
  for (const sha of shas) {
    const contains = commitContains(repo, fromSha, sha);
    if (contains === null) return { status: 'error', reason: `could not compare ${fromSha.slice(0, 7)}…${sha.slice(0, 7)}` };
    if (!contains) continue;
    const shaRuns = runs.filter((r) => r.headSha === sha);
    const matched = [];
    let pendingRuns = false;
    for (const run of shaRuns) {
      const jobs = runJobs(repo, run);
      if (!jobs) return { status: 'error', reason: `could not read the jobs of run ${run.databaseId}` };
      const hits = jobs.filter((j) => pattern.test(j.name) && j.conclusion !== 'skipped');
      matched.push(...hits.map((j) => ({ ...j, runUrl: run.url, workflow: run.workflowName })));
      if (run.status !== 'completed' && !hits.length) pendingRuns = true;
    }
    if (!matched.length) {
      if (pendingRuns) return { status: 'pending', sha, reason: 'runs in progress, no deploy job yet' };
      continue; // nothing of this stage deployed here
    }
    const jobs = matched.map((j) => ({ name: `${j.workflow} / ${j.name}`, url: j.url ?? j.runUrl, conclusion: j.conclusion, status: j.status }));
    if (matched.some((j) => j.status !== 'completed') || pendingRuns) return { status: 'running', sha, jobs };
    if (matched.some((j) => ['failure', 'timed_out', 'startup_failure'].includes(j.conclusion))) return { status: 'failure', sha, jobs };
    if (matched.every((j) => j.conclusion === 'cancelled')) continue; // superseded by a newer deploy
    const finishedAt = matched.map((j) => j.completedAt).filter(Boolean).sort().pop() ?? new Date().toISOString();
    return { status: 'success', sha, jobs, finishedAt };
  }
  return { status: 'pending' };
}

/**
 * Whether `repo` can deploy `stage` at all, from its workflow files on `ref`:
 *   'no'      — no workflow mentions the stage's deploy job, none mentions "deploy", and none
 *               calls a workflow in another repo (its jobs are not visible here): nothing to wait for;
 *   'yes'     — something may deploy it (the job, the word "deploy" or a remote reusable workflow);
 *   'unknown' — the workflows could not be read (try again later).
 * Errs on 'yes': a stage is only skipped when nothing in the repo looks like a deploy.
 */
export function stageDeploys(repo, ref, stage) {
  const list = ghJson(['api', `repos/${repo}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`]);
  if (list.error) return /not found|404/i.test(list.error) ? 'no' : 'unknown';
  const files = (Array.isArray(list.data) ? list.data : []).filter((f) => f.type === 'file' && /\.ya?ml$/i.test(f.name));
  const pattern = patternOf(stage.deployJob);
  for (const f of files) {
    const res = gh(['api', `repos/${repo}/contents/${f.path}?ref=${encodeURIComponent(ref)}`, '-H', 'Accept: application/vnd.github.raw']);
    if (res.status !== 0) return 'unknown';
    const text = res.stdout ?? '';
    if (pattern.test(text) || /deploy/i.test(text)) return 'yes';
    // `uses: owner/repo/.github/workflows/x.yml@ref`: jobs defined elsewhere, may deploy.
    if (/^\s*uses:\s*[\w.-]+\/[\w.-]+\/\.github\/workflows\//m.test(text)) return 'yes';
  }
  return 'no';
}

/**
 * The first published release (oldest first, after `since`) whose tag contains `mergeSha`,
 * else null. { tag, url, publishedAt, sha } or { error }.
 */
export function findReleaseTag({ repo, mergeSha, since, tagPattern }) {
  const r = ghJson(['release', 'list', '--repo', repo, '-L', '30', '--json', 'tagName,publishedAt,isDraft,isPrerelease']);
  if (r.error) return { error: r.error };
  const pattern = tagPattern ? patternOf(tagPattern) : null;
  const releases = r.data
    .filter((x) => !x.isDraft && !x.isPrerelease && x.publishedAt && x.publishedAt >= since)
    .filter((x) => !pattern || pattern.test(x.tagName))
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  for (const rel of releases) {
    const contains = commitContains(repo, mergeSha, rel.tagName);
    if (contains === null) return { error: `could not compare ${mergeSha.slice(0, 7)}…${rel.tagName}` };
    if (!contains) continue;
    const c = ghJson(['api', `repos/${repo}/commits/${rel.tagName}`, '--jq', '{sha: .sha}']);
    if (c.error) return { error: c.error };
    return { tag: rel.tagName, url: `https://github.com/${repo}/releases/tag/${rel.tagName}`, publishedAt: rel.publishedAt, sha: c.data.sha };
  }
  return null;
}

/** Minutes → ms. */
export function checkTime(deployFinishedAt, minutes) {
  return new Date(new Date(deployFinishedAt).getTime() + minutes * 60_000).toISOString();
}

/** HH:MM in local time (feeds and the TUI show local times). */
const localHm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

/** Short "staging · v1.2.0 · check 2/2 at 14:02" (local time; "due now" once overdue) for feeds and the TUI. */
export function describeRelease(rel, cfg, now = Date.now()) {
  if (!rel) return '';
  const total = cfg?.release?.checksAt?.length ?? rel.checksTotal ?? 0;
  const bits = [rel.stage];
  if (rel.tag) bits.push(rel.tag);
  if (rel.phase === 'tag') bits.push('waiting for a release');
  else if (rel.phase === 'deploy') bits.push(rel.deploy?.status === 'running' ? 'deploying' : 'waiting for the deploy');
  else if (rel.phase === 'monitor') {
    const when = !rel.nextCheckAt ? '' : Date.parse(rel.nextCheckAt) <= now ? ' due now' : ` at ${localHm(rel.nextCheckAt)}`;
    bits.push(`check ${Math.min((rel.checks?.length ?? 0) + 1, total)}/${total}${when}`);
  }
  return bits.join(' · ');
}
