import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { gh } from './gh.js';
import { reviewPath } from './reviews.js';

/**
 * Before E2E QA: the PR's own CI on its current head. A QA env deploys the branch, so a
 * red CI (a test that fails, an app that doesn't boot) is cheaper to fix first, and QA
 * on a head whose CI still runs may test code that is about to change.
 *
 *   pass    → every check finished green (or skipped): QA goes ahead
 *   none    → the head has no checks yet; past qa.ciGraceMin, the repo has no CI: go ahead
 *   wait    → checks still running (QA waits up to qa.ciWaitMin, then goes ahead)
 *   fail    → checks failed: a fix round with them as the finding (up to qa.ciFixRounds)
 *
 * Options (qa.*): waitForCi (true), ciWaitMin (30), ciGraceMin (3), ciFixRounds (2),
 * ciIgnore (check-name regexes never waited for or fixed, e.g. "^release").
 */

export const CI_DEFAULTS = { waitForCi: true, ciWaitMin: 30, ciGraceMin: 3, ciFixRounds: 2, ciIgnore: [] };

// Finished without a verdict on the code: not a failure, not something to wait for.
const NO_VERDICT = new Set(['SKIPPED', 'NEUTRAL', 'CANCELLED', 'STALE']);
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

/** The PR head and its checks ({ name, status, conclusion, url }), or null when gh fails. */
export function prChecks(prUrl, { run = gh } = {}) {
  const res = run(['pr', 'view', prUrl, '--json', 'headRefOid,statusCheckRollup']);
  if (res.status !== 0) return null;
  let pr;
  try { pr = JSON.parse(res.stdout); } catch { return null; }
  return {
    head: pr.headRefOid ?? null,
    checks: (pr.statusCheckRollup ?? []).map((c) => ({
      name: [c.workflowName, c.name ?? c.context].filter(Boolean).join(' / ') || 'check',
      status: c.status ?? (c.state === 'PENDING' || c.state === 'EXPECTED' ? 'IN_PROGRESS' : 'COMPLETED'),
      conclusion: c.conclusion || (c.state && c.state !== 'PENDING' && c.state !== 'EXPECTED' ? c.state : null),
      url: c.detailsUrl ?? c.targetUrl ?? null,
    })),
  };
}

/** Classify a head's checks: { kind, failed[], pending[] }. */
export function classifyChecks(checks, ignore = []) {
  const res = ignore.map((r) => new RegExp(r, 'i'));
  const relevant = checks.filter((c) => !res.some((r) => r.test(c.name)));
  const pending = relevant.filter((c) => c.status !== 'COMPLETED');
  const failed = relevant.filter((c) => c.status === 'COMPLETED' && FAILED.has(String(c.conclusion).toUpperCase()));
  const judged = relevant.filter((c) => c.status === 'COMPLETED' && !NO_VERDICT.has(String(c.conclusion).toUpperCase()));
  // A failure is final even while other checks run: no point waiting for the rest.
  if (failed.length) return { kind: 'fail', failed, pending };
  if (pending.length) return { kind: 'wait', failed, pending };
  return { kind: judged.length ? 'pass' : 'none', failed, pending };
}

/**
 * The gate for one issue: { kind: 'go' | 'wait' | 'fix' | 'human', reason, head, failed }.
 * `since` is when QA started waiting on this head (lc.ciWait), `now` the clock.
 */
/**
 * @param {any} lc
 * @param {Record<string, any>} [qaCfg]
 * @param {{ fetch?: (prUrl: string) => any, now?: number }} [opts]
 * @returns {{ kind: 'go' | 'wait' | 'fix' | 'human', reason: string | null, head?: string, since?: number, failed?: { name: string }[] }}
 */
export function ciGate(lc, qaCfg = {}, { fetch = prChecks, now = Date.now() } = {}) {
  const opts = { ...CI_DEFAULTS, ...qaCfg };
  if (!opts.waitForCi || !lc.prUrl) return { kind: 'go', reason: null };
  const pr = fetch(lc.prUrl);
  if (!pr) return { kind: 'go', reason: 'could not read the PR checks — QA goes ahead' };
  const { kind, failed, pending } = classifyChecks(pr.checks, opts.ciIgnore);
  const since = lc.ciWait?.head === pr.head ? Date.parse(lc.ciWait.since) : now;
  const waited = (now - since) / 60_000;
  const head = pr.head?.slice(0, 7) ?? '?';
  if (kind === 'pass') return { kind: 'go', head: pr.head, reason: `CI green on ${head}` };
  if (kind === 'none') {
    return waited < opts.ciGraceMin
      ? { kind: 'wait', head: pr.head, since, reason: `no CI checks on ${head} yet` }
      : { kind: 'go', head: pr.head, reason: null };
  }
  if (kind === 'wait') {
    return waited < opts.ciWaitMin
      ? { kind: 'wait', head: pr.head, since, reason: `CI still running on ${head} (${pending.length} check(s): ${pending.slice(0, 3).map((c) => c.name).join(', ')})` }
      : { kind: 'go', head: pr.head, reason: `CI still running on ${head} after ${opts.ciWaitMin} min — QA goes ahead` };
  }
  const names = failed.map((c) => c.name).join(', ');
  if ((lc.ciFixRound ?? 0) >= opts.ciFixRounds) {
    return { kind: 'human', head: pr.head, failed, reason: `CI still fails on ${head} after ${lc.ciFixRound} CI fix round(s): ${names}` };
  }
  return { kind: 'fix', head: pr.head, failed, reason: `CI fails on ${head}: ${names}` };
}

/** The GitHub Actions run id of a check's details URL (…/actions/runs/<id>/job/<id>), or null. */
export function runIdOf(url) {
  return /\/actions\/runs\/(\d+)/.exec(url ?? '')?.[1] ?? null;
}

/**
 * Write the failed checks as the blocking finding of the issue's review file, for the
 * fixing session. Earlier findings that still stand stay after it.
 */
export function writeCiFinding(identifier, lc, gate, { path = reviewPath(identifier) } = {}) {
  let prev = null;
  try { prev = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; } catch { prev = null; }
  const repo = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(lc.prUrl ?? '')?.[1];
  const runs = [...new Set(gate.failed.map((c) => runIdOf(c.url)).filter(Boolean))];
  const logs = runs.map((id) => `\`gh run view ${id}${repo ? ` -R ${repo}` : ''} --log-failed\``).join(', ');
  const finding = {
    severity: 'blocking',
    needsHuman: false,
    file: null,
    line: null,
    source: 'ci',
    problem: `The PR's CI fails on its head ${gate.head?.slice(0, 7) ?? ''}: ${gate.failed.map((c) => `${c.name}${c.url ? ` (${c.url})` : ''}`).join('; ')}. E2E QA waits until it is green: a QA env deploys this branch.`,
    suggestion: `Read the failed logs${logs ? ` (${logs})` : ''}, find the cause and fix it. If a failure is unrelated to this PR (a flaky test, a broken main), say so with the evidence instead of changing unrelated code. Run the failing tests locally (unit, e2e, whatever failed) and make sure they pass before you finish.`,
  };
  const keep = (prev?.issues ?? []).filter((i) => i.source !== 'ci' && i.severity !== 'blocking');
  const review = {
    ...(prev ?? {}),
    identifier,
    round: (prev?.round ?? 0) + 1,
    hasIssues: true,
    severity: 'blocking',
    summary: `The PR's CI is red (${gate.failed.length} failed check(s)). Fix it first.`,
    issues: [finding, ...keep],
  };
  writeFileSync(path, JSON.stringify(review, null, 2));
  return review;
}
