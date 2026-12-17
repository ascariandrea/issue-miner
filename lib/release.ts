import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { gh } from './gh.js';
import type { Config, ReleaseRecord } from './types.js';

/** A release stage as loadConfig fills it in. */
export type ReleaseStage = Config['release']['stages'][number];
type ReleaseConfig = Pick<Config, 'release'>;

/** A deploy job of a stage, as findDeploy reports it. */
export interface DeployJob { name: string; url?: string; conclusion?: string | null; status?: string }

/** What findDeploy found for a stage. */
export interface DeployState {
  status: 'pending' | 'running' | 'success' | 'failure' | 'error';
  sha?: string;
  jobs?: DeployJob[];
  finishedAt?: string;
  reason?: string;
}

/** A release containing the change (findReleaseTag). */
export interface ReleaseTag { tag: string; url: string; publishedAt: string; sha: string }

/** state/release/<ID>.check.json, written by a monitoring session. */
export interface ReleaseCheckFile { verdict?: string; summary?: string; findings?: unknown; suspectedCause?: string | null; [more: string]: unknown }

type GhJson<T> = { data: T; error?: undefined } | { error: string; data?: undefined };
/** A workflow run as `gh run list --json` gives it. */
interface GhRun { databaseId: number; headSha: string; status: string; conclusion: string | null; workflowName: string; createdAt: string; url: string }
/** A job of a run (`gh run view --json jobs`). */
interface GhRunJob { name: string; url?: string; status: string; conclusion: string | null; completedAt?: string }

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

export function releaseCheckPath(identifier: string): string {
  return resolve(RELEASE_DIR, `${identifier}.check.json`);
}

export function releaseFixPath(identifier: string): string {
  return resolve(RELEASE_DIR, `${identifier}.fix.json`);
}

export function ensureReleaseDir(): void {
  mkdirSync(RELEASE_DIR, { recursive: true });
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; }
}

export function readReleaseCheck(identifier: string): ReleaseCheckFile | null {
  return readJson<ReleaseCheckFile>(releaseCheckPath(identifier));
}

export function clearReleaseCheck(identifier: string): void {
  rmSync(releaseCheckPath(identifier), { force: true });
}

export const CHECK_VERDICTS = new Set<string>(['ok', 'regression', 'inconclusive']);

/** owner/repo of a GitHub PR URL. */
export function repoOfPr(prUrl: string | null | undefined): string | null {
  const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/.exec(prUrl ?? '');
  return m?.[1] ?? null;
}

/** Whether release tracking applies to this PR's repo. */
export function releaseApplies(cfg: ReleaseConfig, prUrl: string | null | undefined): boolean {
  if (!cfg.release?.enabled || !cfg.release.stages.length) return false;
  const repo = repoOfPr(prUrl);
  if (!repo) return false;
  return !cfg.release.repos.length || cfg.release.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
}

export function stageConfig(cfg: ReleaseConfig, name: string): ReleaseStage | null {
  return cfg.release.stages.find((s) => s.name === name) ?? null;
}

export function nextStage(cfg: ReleaseConfig, name: string): ReleaseStage | null {
  const i = cfg.release.stages.findIndex((s) => s.name === name);
  return i === -1 ? null : cfg.release.stages[i + 1] ?? null;
}

/** The lc.release fields that start waiting for a stage. */
export function enterStage(stage: Pick<ReleaseStage, 'name' | 'trigger'>, now = new Date().toISOString()): Pick<ReleaseRecord, 'stage' | 'phase' | 'since' | 'tag' | 'tagSha' | 'deploy' | 'checks' | 'checksSkipped' | 'nextCheckAt'> {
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
export function pastChecksWindow(finishedAt: string, checksAt: number[], now = Date.now()): boolean {
  const lastMin = Math.max(0, ...checksAt);
  return now - Date.parse(finishedAt) > (lastMin + CATCH_UP_GRACE_MIN) * 60_000;
}

function ghJson<T>(args: string[]): GhJson<T> {
  const res = gh(args);
  if (res.status !== 0) return { error: (res.stderr || res.stdout || '').trim().split('\n').pop() || `gh exited ${res.status}` };
  try { return { data: JSON.parse(res.stdout) as T }; } catch (err) { return { error: `bad gh output: ${(err as Error).message}` }; }
}

/** Merge commit, merge time and base branch of a merged PR. */
export function mergeInfo(prUrl: string): { mergeSha: string; mergedAt: string; base: string; error?: undefined } | { error: string } {
  const r = ghJson<{ mergeCommit?: { oid?: string } | null; mergedAt: string; baseRefName: string; state?: string }>(['pr', 'view', prUrl, '--json', 'mergeCommit,mergedAt,baseRefName,state']);
  if (r.error !== undefined) return { error: r.error };
  const { mergeCommit, mergedAt, baseRefName, state } = r.data;
  if (state !== 'MERGED' || !mergeCommit?.oid) return { error: `PR is ${state?.toLowerCase() ?? 'unknown'}, not merged` };
  return { mergeSha: mergeCommit.oid, mergedAt, base: baseRefName };
}

// Per-process caches: a watch runs for hours and asks the same questions every tick.
const containsCache = new Map<string, boolean>();
const jobsCache = new Map<number, GhRunJob[]>();

/** Whether commit `sha` contains commit `base` (base is `sha` or one of its ancestors). */
export function commitContains(repo: string, base: string, sha: string): boolean | null {
  if (base === sha) return true;
  const key = `${repo}:${base}:${sha}`;
  const cached = containsCache.get(key);
  if (cached !== undefined) return cached;
  const r = ghJson<{ status: string }>(['api', `repos/${repo}/compare/${base}...${sha}`, '--jq', '{status: .status}']);
  if (r.error !== undefined) return null; // unknown: try again next time
  const yes = r.data.status === 'ahead' || r.data.status === 'identical';
  containsCache.set(key, yes);
  return yes;
}

function runJobs(repo: string, run: GhRun): GhRunJob[] | null {
  const cached = jobsCache.get(run.databaseId);
  if (cached) return cached;
  const r = ghJson<{ jobs?: GhRunJob[] }>(['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'jobs']);
  if (r.error !== undefined) return null;
  const jobs = r.data.jobs ?? [];
  if (run.status === 'completed') jobsCache.set(run.databaseId, jobs);
  return jobs;
}

function patternOf(text: string): { test: (s: string) => boolean } {
  try { return new RegExp(text, 'i'); } catch { return { test: (s: string) => s.toLowerCase().includes(String(text).toLowerCase()) }; }
}

/**
 * The deploy of `stage` that ships commit `fromSha`: the first commit on `branch` (from
 * `fromSha` on, created after `since`) whose runs have a non-skipped job matching
 * stage.deployJob. A deploy cancelled for a newer one (concurrency) is skipped over.
 *
 * Returns { status: 'pending' | 'running' | 'success' | 'failure' | 'error', sha?, jobs?, finishedAt?, reason? }.
 */
export function findDeploy({ repo, branch, fromSha, since, stage }: {
  repo: string;
  branch: string;
  fromSha: string;
  since: string;
  stage: Pick<ReleaseStage, 'deployJob' | 'workflows'>;
}): DeployState {
  const sinceDay = new Date(new Date(since).getTime() - 10 * 60_000).toISOString().slice(0, 19);
  const list = ghJson<GhRun[]>(['run', 'list', '--repo', repo, '--branch', branch, '--created', `>=${sinceDay}`, '-L', '60',
    '--json', 'databaseId,headSha,status,conclusion,workflowName,createdAt,url']);
  if (list.error !== undefined) return { status: 'error', reason: list.error };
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
    const matched: (GhRunJob & { runUrl: string; workflow: string })[] = [];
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
    const jobs = matched.map((j): DeployJob => ({ name: `${j.workflow} / ${j.name}`, url: j.url ?? j.runUrl, conclusion: j.conclusion, status: j.status }));
    if (matched.some((j) => j.status !== 'completed') || pendingRuns) return { status: 'running', sha, jobs };
    if (matched.some((j) => j.conclusion !== null && ['failure', 'timed_out', 'startup_failure'].includes(j.conclusion))) return { status: 'failure', sha, jobs };
    if (matched.every((j) => j.conclusion === 'cancelled')) continue; // superseded by a newer deploy
    const finishedAt = matched.map((j) => j.completedAt).filter((t): t is string => Boolean(t)).sort().pop() ?? new Date().toISOString();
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
export function stageDeploys(repo: string, ref: string, stage: Pick<ReleaseStage, 'deployJob'>): 'yes' | 'no' | 'unknown' {
  const list = ghJson<{ type: string; name: string; path: string }[]>(['api', `repos/${repo}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`]);
  if (list.error !== undefined) return /not found|404/i.test(list.error) ? 'no' : 'unknown';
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
export function findReleaseTag({ repo, mergeSha, since, tagPattern }: { repo: string; mergeSha: string; since: string; tagPattern?: string | null }): ReleaseTag | { error: string } | null {
  const r = ghJson<{ tagName: string; publishedAt: string; isDraft: boolean; isPrerelease: boolean }[]>(['release', 'list', '--repo', repo, '-L', '30', '--json', 'tagName,publishedAt,isDraft,isPrerelease']);
  if (r.error !== undefined) return { error: r.error };
  const pattern = tagPattern ? patternOf(tagPattern) : null;
  const releases = r.data
    .filter((x) => !x.isDraft && !x.isPrerelease && x.publishedAt && x.publishedAt >= since)
    .filter((x) => !pattern || pattern.test(x.tagName))
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  for (const rel of releases) {
    const contains = commitContains(repo, mergeSha, rel.tagName);
    if (contains === null) return { error: `could not compare ${mergeSha.slice(0, 7)}…${rel.tagName}` };
    if (!contains) continue;
    const c = ghJson<{ sha: string }>(['api', `repos/${repo}/commits/${rel.tagName}`, '--jq', '{sha: .sha}']);
    if (c.error !== undefined) return { error: c.error };
    return { tag: rel.tagName, url: `https://github.com/${repo}/releases/tag/${rel.tagName}`, publishedAt: rel.publishedAt, sha: c.data.sha };
  }
  return null;
}

/** Minutes → ms. */
export function checkTime(deployFinishedAt: string, minutes: number): string {
  return new Date(new Date(deployFinishedAt).getTime() + minutes * 60_000).toISOString();
}

/** HH:MM in local time (feeds and the TUI show local times). */
const localHm = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

/** Short "staging · v1.2.0 · check 2/2 at 14:02" (local time; "due now" once overdue) for feeds and the TUI. */
export function describeRelease(rel: Pick<ReleaseRecord, 'stage' | 'tag' | 'phase' | 'deploy' | 'nextCheckAt' | 'checks' | 'checksTotal'> | null | undefined, cfg?: { release?: { checksAt?: number[] } } | null, now = Date.now()): string {
  if (!rel) return '';
  const total = cfg?.release?.checksAt?.length ?? rel.checksTotal ?? 0;
  const bits: string[] = [rel.stage];
  if (rel.tag) bits.push(rel.tag);
  if (rel.phase === 'tag') bits.push('waiting for a release');
  else if (rel.phase === 'deploy') bits.push(rel.deploy?.status === 'running' ? 'deploying' : 'waiting for the deploy');
  else if (rel.phase === 'monitor') {
    const when = !rel.nextCheckAt ? '' : Date.parse(rel.nextCheckAt) <= now ? ' due now' : ` at ${localHm(rel.nextCheckAt)}`;
    bits.push(`check ${Math.min((rel.checks?.length ?? 0) + 1, total)}/${total}${when}`);
  }
  return bits.join(' · ');
}
