import { normalizeChecks } from './merge.js';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { WORKSPACE_ROOT } from './config.js';
import { getLifecycle } from './lifecycle.js';

/** A PR as `gh pr view --json <fields>` returns it (the fields issue-miner asks for). */
export interface GhPr {
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft?: boolean;
  number?: number;
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  title?: string;
  body?: string;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  labels?: { name: string }[];
  comments?: GhComment[];
  reviews?: GhReview[];
  commits?: { oid: string; committedDate: string }[];
  statusCheckRollup?: GhCheck[];
  author?: { login: string } | null;
  updatedAt?: string;
}
export interface GhComment { author?: { login: string } | null; body: string; createdAt: string }
export interface GhReview { author?: { login: string } | null; body: string; state: string; submittedAt?: string | null; commit?: { oid: string } | null }
/** A check run ({ name, status, conclusion }) or a commit status ({ context, state }). */
export interface GhCheck { name?: string; status?: string; conclusion?: string | null; context?: string; state?: string }

/** What findPrForIssue tells about an issue's PR. */
export interface IssuePr {
  url: string;
  state: GhPr['state'];
  isMerged: boolean;
  isClosed: boolean;
  branch: string | undefined;
  base: string | null;
  reviewDecision: GhPr['reviewDecision'];
  latestReview: GhReview | null;
  reviews: GhReview[];
  headRefOid: string | null;
  isDraft: boolean;
  mergeable: string | null;
  mergeStateStatus: string | null;
  checks: ReturnType<typeof normalizeChecks>;
  labels: string[];
  comments: GhComment[];
  headCommittedAt: string | null;
}

type GhResult = SpawnSyncReturns<string>;

/**
 * Run gh. An env GITHUB_TOKEN/GH_TOKEN overrides gh's keyring login; when a
 * call fails with one set (rejected, or a token that cannot see the repo and
 * gets a 404 / "Could not resolve"), retry once without it so the keyring
 * login is used — the one agent sessions use with `env -u GITHUB_TOKEN gh`.
 */
/**
 * Mark a draft PR ready for review (`gh pr ready`). An already-ready PR counts as done.
 * Returns { ok, out }.
 */
export function markPrReady(prUrl: string): { ok: boolean; out: string } {
  const res = gh(['pr', 'ready', prUrl]);
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
  return { ok: res.status === 0 || /already .*ready/i.test(out), out: out.split('\n').pop() ?? '' };
}

/** The PR's current head commit, or null when GitHub can't tell. */
export function prHeadOid(prUrl: string | null | undefined): string | null {
  if (!prUrl) return null;
  const res = gh(['pr', 'view', prUrl, '--json', 'headRefOid']);
  if (res.status !== 0) return null;
  try { return (JSON.parse(res.stdout) as { headRefOid?: string }).headRefOid ?? null; } catch { return null; }
}

export function gh(args: string[], opts: Omit<SpawnSyncOptions, 'encoding'> = {}): GhResult {
  const res = spawnSync('gh', args, { ...opts, encoding: 'utf8' });
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (res.status === 0 || !envToken) return res;
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return spawnSync('gh', args, { ...opts, env, encoding: 'utf8' });
}

/**
 * List open PRs in the given repos. Filters out drafts, bots, and PRs
 * whose author is in `ignoreAuthors`. If `requireLabel` is set, only PRs
 * carrying that label are returned.
 *
 * Returns rows: { repo, url, number, title, author, labels, headRefOid, updatedAt, isDraft }.
 */
export interface ReviewablePr { repo: string; url: string; number: number | undefined; title: string | undefined; author: string; labels: string[]; headRefOid: string | undefined; headRefName: string | undefined; updatedAt: string | undefined; isDraft: boolean | undefined }

export function listOpenPrsForReview({ repos = [], ignoreAuthors = [], requireLabel = null }: { repos?: string[]; ignoreAuthors?: string[]; requireLabel?: string | null } = {}): ReviewablePr[] {
  const ignore = new Set(ignoreAuthors);
  const all: ReviewablePr[] = [];
  for (const repo of repos) {
    const res = gh(
      [
        'pr', 'list', '--repo', repo, '--state', 'open',
        '--json', 'url,number,title,author,labels,headRefOid,headRefName,updatedAt,isDraft',
        '--limit', '50',
      ],
    );
    if (res.status !== 0) continue;
    let rows: GhPr[];
    try { rows = JSON.parse(res.stdout) as GhPr[]; } catch { continue; }
    for (const r of rows) {
      if (r.isDraft) continue;
      const author = r.author?.login ?? '';
      if (ignore.has(author)) continue;
      const labelNames = (r.labels ?? []).map((l) => l.name);
      if (requireLabel && !labelNames.includes(requireLabel)) continue;
      all.push({
        repo,
        url: r.url,
        number: r.number,
        title: r.title,
        author,
        labels: labelNames,
        headRefOid: r.headRefOid,
        headRefName: r.headRefName,
        updatedAt: r.updatedAt,
        isDraft: r.isDraft,
      });
    }
  }
  return all;
}

function ghJson<T>(args: string[], cwd?: string): T | null {
  const res = gh(args, { cwd });
  if (res.status !== 0) return null;
  try { return JSON.parse(res.stdout) as T; } catch { return null; }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/*
 * One GitHub call per watch tick instead of one `gh pr view` per tracked PR: primePrCache(urls)
 * fetches every PR in a single GraphQL query and stores each in the shape `gh pr view --json`
 * gives, so findPrForIssue reads it from there. A failed query leaves the cache empty and every
 * lookup falls back to its own `gh pr view`.
 */
const PR_FRAGMENT = `fragment P on PullRequest {
  url state isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus title body reviewDecision
  labels(first: 50) { nodes { name } }
  comments(last: 100) { nodes { author { login } body createdAt } }
  reviews(last: 100) { nodes { author { login } body state submittedAt } }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 100) { nodes {
    __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } }
}`;

const prCache = new Map<string, GhPr>(); // url → gh-pr-view-shaped object
const PR_REF = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;

/** A GraphQL PullRequest → what `gh pr view --json <fields>` returns for it. */
/** A PullRequest node of the batch query (PR_FRAGMENT). */
interface GraphqlPr extends Omit<GhPr, 'labels' | 'comments' | 'reviews' | 'commits' | 'statusCheckRollup'> {
  labels?: { nodes: { name: string }[] };
  comments?: { nodes: GhComment[] };
  reviews?: { nodes: GhReview[] };
  commits?: { nodes: { commit: { oid: string; committedDate: string; statusCheckRollup?: { contexts?: { nodes: (GhCheck & { __typename?: string })[] } } | null } }[] };
}

export function ghShapeFromGraphql(n: GraphqlPr): GhPr {
  const last = n.commits?.nodes?.[n.commits.nodes.length - 1]?.commit ?? null;
  return {
    url: n.url,
    state: n.state,
    isDraft: n.isDraft,
    headRefName: n.headRefName,
    headRefOid: n.headRefOid,
    baseRefName: n.baseRefName,
    mergeable: n.mergeable,
    mergeStateStatus: n.mergeStateStatus,
    title: n.title,
    body: n.body,
    reviewDecision: n.reviewDecision || null,
    labels: n.labels?.nodes ?? [],
    comments: n.comments?.nodes ?? [],
    reviews: n.reviews?.nodes ?? [],
    commits: last ? [{ oid: last.oid, committedDate: last.committedDate }] : [],
    statusCheckRollup: (last?.statusCheckRollup?.contexts?.nodes ?? []).map(({ __typename, ...c }) => c),
  };
}

/** The GraphQL query for these PR urls (aliases p0…), or null when none parses. */
export function prBatchQuery(urls: (string | null | undefined)[]): string | null {
  const parts: string[] = [];
  urls.forEach((u, i) => {
    const m = PR_REF.exec(u ?? '');
    if (m) parts.push(`p${i}: repository(owner: ${JSON.stringify(m[1])}, name: ${JSON.stringify(m[2])}) { pullRequest(number: ${m[3]}) { ...P } }`);
  });
  return parts.length ? `query {\n${parts.join('\n')}\n}\n${PR_FRAGMENT}` : null;
}

/** Fetch these PRs in one query into the cache; returns how many were cached. */
export function primePrCache(urls: (string | null | undefined)[], { run = gh }: { run?: (args: string[]) => { stdout?: string | null } } = {}): number {
  prCache.clear();
  const list = [...new Set(urls.filter((u): u is string => Boolean(u)))];
  const query = prBatchQuery(list);
  if (!query) return 0;
  const res = run(['api', 'graphql', '-f', `query=${query}`]);
  type Batch = Record<string, { pullRequest?: GraphqlPr | null } | null>;
  const data = ((): Batch | null => {
    try { return (JSON.parse(res.stdout ?? '') as { data?: Batch | null }).data ?? null; } catch { return null; }
  })();
  if (!data) return 0; // whole query failed: every lookup falls back to gh pr view
  list.forEach((u, i) => {
    const pr = data[`p${i}`]?.pullRequest;
    if (pr) prCache.set(u, ghShapeFromGraphql(pr));
  });
  return prCache.size;
}

export function clearPrCache(): void {
  prCache.clear();
}

/** `gh pr view <url> --json …` from the tick's cache, else from gh. */
function viewPr(url: string, fields: string, cwd: string): GhPr | null {
  return prCache.get(url) ?? ghJson<GhPr>(['pr', 'view', url, '--json', fields], cwd);
}

const PR_URL_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

/** PR URLs mentioned in a text (e.g. an agent session's final message), last first. */
export function prUrlsIn(text: unknown): string[] {
  return [...new Set(String(text ?? '').match(PR_URL_RE) ?? [])].reverse();
}

/**
 * Look up the PR of a Linear issue.
 * Returns { url, state, isMerged, isClosed, branch, reviewDecision, latestReview, reviews } or null.
 * A known PR closed without merging is replaced by another open/merged PR
 * of the issue when there is one; otherwise it is returned with isClosed.
 *
 * `reviewDecision`: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null
 * `latestReview`: the most recent submitted human review (submittedAt + state + body), or null
 *
 * Order: the known PR (lc.prUrl), then `hintUrls` (e.g. the URL the opening-pr
 * session printed) when the PR is on the issue's branch or names the issue,
 * then the PR whose head is the issue's branch, then a search for the id.
 * The search goes through GitHub's search index, which lags PR creation by a
 * few seconds: `searchRetries` retries it every `retryDelayMs`.
 *
 * Runs inside the issue's worktree / project dir so gh searches that repo
 * (booking, payments, …), not the workspace root repo itself.
 */
/**
 * Whether a PR found by search (or named by a session) is the issue's own: the ID in its title
 * or head branch, or a closing keyword in its body ("Fixes ENG-1"). A bare mention in the body
 * ("web still uses the old flow until ENG-1") is another issue's PR talking about this one.
 */
export function prBelongsTo(pr: Pick<GhPr, 'title' | 'headRefName' | 'body'>, identifier: string): boolean {
  const id = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = new RegExp(`(^|[^A-Za-z0-9])${id}(?![0-9])`, 'i');
  if (word.test(pr.title || '') || word.test(pr.headRefName || '')) return true;
  return new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|implements?)\\b:?\\s+(\\[)?${id}(?![0-9])`, 'i').test(pr.body || '');
}

export function findPrForIssue(identifier: string, { hintUrls = [], searchRetries = 0, retryDelayMs = 10_000, fresh = false }: { hintUrls?: string[]; searchRetries?: number; retryDelayMs?: number; fresh?: boolean } = {}): IssuePr | null {
  const lc = getLifecycle(identifier);
  const cwd = [lc?.workdirAbs, lc?.projectAbs].find((d) => d && existsSync(d)) ?? WORKSPACE_ROOT;
  const fields = 'url,state,isDraft,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,labels,commits,comments,title,body,reviewDecision,reviews';
  const branch = lc?.pushBranch ?? lc?.branch ?? null;
  const mentions = (p: GhPr) => prBelongsTo(p, identifier);
  // Prefer a live PR: merged, then open, then closed (a closed one may have been replaced).
  const RANK: Record<string, number> = { MERGED: 0, OPEN: 1, CLOSED: 2 };
  const best = (prs: GhPr[] | null | undefined): GhPr | null => [...(prs ?? [])].sort((a, b) => (RANK[a.state] ?? 3) - (RANK[b.state] ?? 3))[0] ?? null;
  let match: GhPr | null = null;
  let closedKnown: GhPr | null = null;
  if (lc?.prUrl) {
    // Known PR (opened by us, or adopted when resuming work): it may not mention the id.
    match = fresh ? ghJson<GhPr>(['pr', 'view', lc.prUrl, '--json', fields], cwd) : viewPr(lc.prUrl, fields, cwd);
    // Closed without merging: look for a replacement before reporting it closed.
    if (match?.state === 'CLOSED') { closedKnown = match; match = null; }
  }
  const notKnown = (p: GhPr) => p.url !== closedKnown?.url;
  for (const url of match ? [] : hintUrls) {
    const pr = ghJson<GhPr>(['pr', 'view', url, '--json', fields], cwd);
    if (pr && notKnown(pr) && ((branch && pr.headRefName === branch) || mentions(pr))) { match = pr; break; }
  }
  if (!match && branch) {
    // Not search-indexed: sees a PR the moment it exists.
    const prs = ghJson<GhPr[]>(['pr', 'list', '--head', branch, '--state', 'all', '--json', fields, '--limit', '5'], cwd);
    match = best(prs?.filter((p) => p.headRefName === branch && notKnown(p)));
  }
  let attempt = 0;
  while (!match && attempt <= searchRetries) {
    if (attempt > 0) sleepMs(retryDelayMs);
    const prs = ghJson<GhPr[]>(['pr', 'list', '--state', 'all', '--search', identifier, '--json', fields, '--limit', '5'], cwd);
    match = best(prs?.filter((p) => mentions(p) && notKnown(p)));
    attempt += 1;
  }
  // Only a closed replacement found: keep reporting the known one.
  if (closedKnown && (!match || match.state === 'CLOSED')) match = closedKnown;
  if (!match) return null;

  const reviews = (match.reviews || [])
    .filter((r) => r.submittedAt) // skip PENDING reviews
    .sort((a, b) => new Date(b.submittedAt ?? 0).getTime() - new Date(a.submittedAt ?? 0).getTime());
  const latestReview = reviews[0] ?? null;

  return {
    url: match.url,
    state: match.state,
    isMerged: match.state === 'MERGED',
    isClosed: match.state === 'CLOSED',
    branch: match.headRefName,
    base: match.baseRefName ?? null,
    reviewDecision: match.reviewDecision ?? null,
    latestReview,
    reviews,
    headRefOid: match.headRefOid ?? null,
    isDraft: Boolean(match.isDraft),
    mergeable: match.mergeable ?? null,
    mergeStateStatus: match.mergeStateStatus ?? null,
    checks: normalizeChecks(match.statusCheckRollup),
    labels: (match.labels ?? []).map((l) => l.name),
    comments: match.comments ?? [],
    headCommittedAt: match.commits?.at(-1)?.committedDate ?? null,
  };
}
