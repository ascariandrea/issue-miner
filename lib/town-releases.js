import { execFile } from 'node:child_process';
import { repoOfPr } from './release.js';

/**
 * The release pad of Issue Miner Town: issue-miner's merged issues grouped by the release that
 * ships them, with every PR in that release (from the GitHub release notes, or the pending
 * release-please PR for the next one) and how far the release got through cfg.release.stages.
 *
 * The stages come from two sources. The lifecycle says what issue-miner followed and checked.
 * GitHub Actions says what really deployed: the first successful run of the stage's deployJob on
 * the base branch whose commit contains the release (its tag, or our newest merge). When a watch
 * stopped following an issue, GitHub still tells the truth, and the release says it is unwatched.
 *
 * { releases: [{ key, repo, kind: 'tag' | 'next', tag, title, url, at, status, stages: [{ name,
 *   status, deployed: { at, url } | null }], prs: [{ number, title, url, issue }], issues: [id],
 *   unwatched: { since, issues: [id] } | null, pollable: [id], checkable: [id], releasable: [id],
 *   unchecked: [id] (released with its last stage's checks skipped) }] }
 */

const TTL_MS = 5 * 60_000;
// A check due this long ago, or a tag/deploy look this old, means no watch follows the issue.
const OVERDUE_MS = 10 * 60_000;
const STALE_POLL_MS = 20 * 60_000;
const MAX_RUNS = 40;
const SHIPPED_FOR_MS = 24 * 3600_000;
const LIVE = new Set(['merged', 'release-waiting', 'release-monitoring', 'release-failed', 'release-fixing']);

/** `gh` with JSON out; null on any failure (the pad then shows issue-miner's own PRs only). */
export function ghJson(args, { timeoutMs = 15_000 } = {}) {
  return new Promise((done) => {
    execFile('gh', args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return done(null);
      try { done(JSON.parse(stdout)); } catch { done(null); }
    });
  });
}

/** PR bullets of release-please notes: "* **api:** do x ([#12](…/issues/12)) ([abc](…))". */
export function prsInNotes(body, repo) {
  const out = [];
  const seen = new Set();
  for (const line of String(body ?? '').split('\n')) {
    const m = /^\s*[*-]\s+(.*?)\s*\(\[#(\d+)\]\([^)]*\)\)/.exec(line) ?? /^\s*[*-]\s+(.*?)\s+(?:by @\S+ )?in https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/.exec(line);
    if (!m || seen.has(m[2])) continue;
    seen.add(m[2]);
    out.push({ number: Number(m[2]), title: m[1].replace(/\*\*([^*]+):\*\*/, '$1:').replace(/\s+/g, ' ').trim().slice(0, 140), url: `https://github.com/${repo}/pull/${m[2]}` });
  }
  return out;
}

const prNumber = (url) => Number(/\/pull\/(\d+)/.exec(url ?? '')?.[1]) || null;
const lastAt = (lc) => Date.parse(lc.history?.at(-1)?.at ?? lc.release?.mergedAt ?? 0) || 0;

/** Where one stage stands for one issue: done | waiting | deploying | watching | failed | todo. */
function stageStatus(lc, stages, i) {
  if (lc.state === 'released') return 'done';
  const rel = lc.release ?? {};
  const cur = Math.max(0, stages.findIndex((s) => s.name === rel.stage));
  if (lc.state === 'merged') return i === 0 ? 'deploying' : 'todo';
  if (i < cur) return 'done';
  if (i > cur) return 'todo';
  if (lc.state === 'release-failed' || lc.state === 'release-fixing') return 'failed';
  return rel.phase === 'tag' ? 'waiting' : rel.phase === 'monitor' ? 'watching' : 'deploying';
}
const RANK = { failed: 0, deploying: 1, watching: 2, deployed: 3, waiting: 4, todo: 5, done: 6 };
const worst = (list) => list.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), 'done');

export function makeReleaseCache() { return new Map(); }

async function cached(cache, key, now, load, ttl = TTL_MS) {
  const hit = cache.get(key);
  if (hit && now - hit.at < ttl) return hit.value;
  const value = await load();
  cache.set(key, { at: now, value });
  return value;
}

const FOREVER = Number.POSITIVE_INFINITY;
/** How far after a merge (or a release) its deploy is looked for, and how many pages of runs. */
const RUN_WINDOW_MS = 3 * 86_400_000;
const MAX_PAGES = 5;
const patternOf = (text) => { try { return new RegExp(text, 'i'); } catch { return { test: (s) => s.toLowerCase().includes(String(text).toLowerCase()) }; } };

/** Map with at most `n` promises in flight. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/**
 * The deploy of `stage` that ships `fromSha`, from GitHub Actions: the oldest completed run on
 * `base` (created after `since`) with a successful job matching stage.deployJob whose commit
 * contains `fromSha`. Completed runs' jobs and commit comparisons never change: cached for good.
 */
export async function githubDeploy({ repo, base, fromSha, since, stage, gh, cache, now }) {
  if (!stage?.deployJob || !fromSha || !since) return null;
  const sinceDay = new Date(Date.parse(since) - 10 * 60_000).toISOString().slice(0, 19);
  // GitHub lists runs newest first, 100 a page: on a busy repo the first page after an older
  // merge holds only today's runs, and the deploy that shipped it is pages back. Look from the
  // merge to RUN_WINDOW_MS after it, page by page, and take the oldest match.
  const until = new Date(Math.min(Date.parse(since) + RUN_WINDOW_MS, now)).toISOString().slice(0, 19);
  const runs = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const got = await cached(cache, `runs:${repo}:${base}:${sinceDay}..${until}:${page}`, now, () =>
      gh(['api', `repos/${repo}/actions/runs?branch=${encodeURIComponent(base)}&status=completed&created=${sinceDay}..${until}&per_page=100&page=${page}`, '-q', '{runs: [.workflow_runs[] | {id, sha: .head_sha, event, name, createdAt: .created_at}]}']),
      Date.parse(until) < now - TTL_MS ? FOREVER : TTL_MS);
    runs.push(...(got?.runs ?? []));
    if ((got?.runs?.length ?? 0) < 100) break;
  }
  const pattern = patternOf(stage.deployJob);
  const list = runs
    .filter((r) => r.event !== 'pull_request' && (!stage.workflows?.length || stage.workflows.includes(r.name)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, MAX_RUNS);
  const jobsOf = await pool(list, 6, (r) => cached(cache, `jobs:${repo}:${r.id}`, now, () =>
    gh(['api', `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`, '-q', '{jobs: [.jobs[] | {name, conclusion, at: .completed_at, url: .html_url}]}']), FOREVER));
  for (const [k, r] of list.entries()) {
    const hit = (jobsOf[k]?.jobs ?? []).find((j) => j.conclusion === 'success' && pattern.test(j.name));
    if (!hit) continue;
    const cmp = await cached(cache, `cmp:${repo}:${fromSha}:${r.sha}`, now, () =>
      gh(['api', `repos/${repo}/compare/${fromSha}...${r.sha}`, '-q', '{status}']), FOREVER);
    if (cmp?.status === 'ahead' || cmp?.status === 'identical') return { at: hit.at, url: hit.url, sha: r.sha };
  }
  return null;
}

/**
 * A release left unchecked (shipped, checks skipped) or not followed (live), with a newer release
 * of the same repo in production after it: its deploy is superseded, and a late check of it
 * rarely tells anything. `superseded: { by }` folds it away on the pad. Releases being checked,
 * failed or on their way are never superseded.
 */
export function markSuperseded(groups) {
  const prodAt = (g) => g.stages?.at(-1)?.deployed?.at ?? (['shipped', 'unchecked'].includes(g.status) ? g.at : null);
  const newest = new Map();
  for (const g of groups) {
    const at = g.kind === 'tag' ? prodAt(g) : null;
    if (at && (!newest.has(g.repo) || at > newest.get(g.repo).at)) newest.set(g.repo, { at, tag: g.tag });
  }
  for (const g of groups) {
    const n = newest.get(g.repo);
    const at = prodAt(g);
    if (['unchecked', 'live'].includes(g.status) && n && n.tag !== g.tag && (!at || at < n.at)) g.superseded = { by: n.tag };
  }
  return groups;
}

/** The earliest deploy of `stage` the issues' release records hold (for that tag, if given). */
export function recordedDeploy(lcs, stage, tag = null) {
  const hits = [];
  for (const lc of lcs) {
    const r = lc.release;
    if (!r) continue;
    for (const h of [...(r.history ?? []), ...(r.stage === stage ? [r] : [])]) {
      if (h.stage !== stage || !h.deploy?.finishedAt || (tag && h.tag && h.tag !== tag)) continue;
      hits.push({ at: h.deploy.finishedAt, url: h.deploy.url ?? null, sha: h.deploy.sha ?? null });
    }
  }
  return hits.sort((a, b) => a.at.localeCompare(b.at))[0] ?? null;
}

/** Issues of a release no watch follows: a check long overdue, or no look at the tag/deploy for a while. */
function unwatchedOf(entries, now) {
  const late = [];
  for (const [id, lc] of entries) {
    if (lc.state !== 'release-waiting') continue;
    const rel = lc.release ?? {};
    const due = rel.phase === 'monitor' ? Date.parse(rel.nextCheckAt ?? '') : Date.parse(rel.checkedAt ?? '') + STALE_POLL_MS;
    if (Number.isFinite(due) && now - due > (rel.phase === 'monitor' ? OVERDUE_MS : 0)) late.push([id, due]);
  }
  if (!late.length) return null;
  return { since: new Date(Math.min(...late.map(([, d]) => d))).toISOString(), issues: late.map(([id]) => id) };
}

export async function townReleases({ lifecycle, cfg, now = Date.now(), gh = ghJson, cache = makeReleaseCache() }) {
  const stages = cfg?.release?.stages ?? [];
  // Merged before release tracking (no lc.release) or long ago: not on the pad.
  const recent = (lc) => now - lastAt(lc) < SHIPPED_FOR_MS;
  const members = Object.entries(lifecycle ?? {}).filter(([, lc]) => lc?.prUrl && (
    lc.state === 'merged' ? recent(lc) : lc.state === 'released' ? recent(lc) : LIVE.has(lc.state)));
  const byRepo = new Map();
  for (const [id, lc] of members) {
    const repo = lc.release?.repo ?? repoOfPr(lc.prUrl);
    if (!repo) continue;
    if (!byRepo.has(repo)) byRepo.set(repo, []);
    byRepo.get(repo).push([id, lc]);
  }
  const out = [];
  for (const [repo, list] of byRepo) {
    const [releases, pending] = await Promise.all([
      cached(cache, `rel:${repo}`, now, () => gh(['api', `repos/${repo}/releases?per_page=10`])),
      cached(cache, `next:${repo}`, now, () => gh(['pr', 'list', '-R', repo, '--label', 'autorelease: pending', '--state', 'open', '--json', 'number,title,url,body', '--limit', '1'])),
    ]);
    const notes = (releases ?? []).map((r) => ({ tag: r.tag_name, title: r.name || r.tag_name, url: r.html_url, at: r.published_at, prs: prsInNotes(r.body, repo) }));
    const groups = new Map();
    for (const [id, lc] of list) {
      const n = prNumber(lc.prUrl);
      const rel = (lc.release?.tag && notes.find((r) => r.tag === lc.release.tag)) || notes.find((r) => r.prs.some((p) => p.number === n));
      const tag = lc.release?.tag ?? rel?.tag ?? null;
      const key = `${repo}@${tag ?? 'next'}`;
      if (!groups.has(key)) {
        const next = !tag ? pending?.[0] : null;
        groups.set(key, {
          key, repo, kind: tag ? 'tag' : 'next', tag,
          title: tag ? (rel?.title ?? tag) : next ? next.title.replace(/^chore(\([^)]*\))?:\s*/, '') : 'next release',
          url: tag ? (rel?.url ?? null) : (next?.url ?? null),
          at: tag ? (rel?.at ?? null) : null,
          prs: tag ? (rel?.prs ?? []).map((p) => ({ ...p })) : next ? prsInNotes(next.body, repo) : [],
          issues: [], lcs: [],
        });
      }
      const g = groups.get(key);
      g.issues.push(id); g.lcs.push(lc); (g.entries ??= []).push([id, lc]);
      const mine = g.prs.find((p) => p.number === n);
      if (mine) mine.issue = id;
      else g.prs.unshift({ number: n, title: lc.title ?? id, url: lc.prUrl, issue: id });
    }
    const tagShas = new Map();
    for (const g of groups.values()) {
      const per = stages.map((_, i) => worst(g.lcs.map((lc) => stageStatus(lc, stages, i))));
      // What really deployed, from GitHub. A release-triggered stage ships the tag; a merge-
      // triggered one ships our newest merge (a release not cut yet can only reach those).
      const base = g.lcs.find((lc) => lc.release?.base)?.release.base ?? 'main';
      const newest = [...g.lcs].filter((lc) => lc.release?.mergeSha).sort((a, b) => String(b.release.mergedAt).localeCompare(String(a.release.mergedAt)))[0]?.release;
      if (g.tag && !tagShas.has(g.tag)) {
        const fromLc = g.lcs.find((lc) => lc.release?.tag === g.tag && lc.release.tagSha)?.release.tagSha;
        tagShas.set(g.tag, fromLc ?? (await cached(cache, `tag:${repo}:${g.tag}`, now, () => gh(['api', `repos/${repo}/commits/${encodeURIComponent(g.tag)}`, '-q', '{sha}']), FOREVER))?.sha ?? null);
      }
      const deployed = await Promise.all(stages.map((s) => {
        const byRelease = s.trigger === 'release';
        if (byRelease && !g.tag) return null;
        // issue-miner saw that deploy itself (a stage it followed through): no need to ask.
        const seen = recordedDeploy(g.lcs, s.name, byRelease ? g.tag : null);
        if (seen) return seen;
        const fromSha = byRelease ? tagShas.get(g.tag) : (newest?.mergeSha ?? tagShas.get(g.tag));
        const since = byRelease ? (g.at ?? newest?.mergedAt) : newest?.mergedAt ?? g.at;
        return githubDeploy({ repo, base, fromSha, since, stage: s, gh, cache, now });
      }));
      g.stages = stages.map((s, i) => {
        // A tag cut means the release stage's wait for it is over, whatever an issue still says.
        let status = per[i] === 'waiting' && g.kind === 'tag' ? 'deploying' : per[i];
        const d = deployed[i] ? { at: deployed[i].at, url: deployed[i].url } : null;
        // GitHub saw it deploy, issue-miner has not checked it yet (or lost track of it).
        if (d && ['deploying', 'waiting', 'todo'].includes(status)) status = 'deployed';
        return { name: s.name, status, deployed: d };
      });
      g.unwatched = unwatchedOf(g.entries, now);
      // Waiting on a deploy, or merged with no release followed (its start failed): a poll
      // looks for the deploys, and for a merged one starts following it.
      g.pollable = g.entries.filter(([, lc]) => lc.state === 'release-waiting' || (lc.state === 'merged' && !lc.release)).map(([id]) => id);
      // Shipped but its last stage never checked (checks skipped): worth a check by hand.
      // Marked released by hand: you checked it yourself, it is not left unchecked.
      const unchecked = ([, lc]) => lc.state === 'released' && lc.release?.history?.at(-1)?.checksSkipped && !lc.release.history.at(-1).byHand && lc.release.history.at(-1).deploy;
      g.unchecked = g.entries.filter(unchecked).map(([id]) => id);
      // What a "Check now" can run on: deployed or waiting for a deploy, or shipped unchecked.
      g.checkable = g.entries.filter((e) => ['release-waiting', 'release-monitoring'].includes(e[1].state) || unchecked(e)).map(([id]) => id);
      g.releasable = g.entries.filter(([, lc]) => ['merged', 'release-waiting', 'release-monitoring'].includes(lc.state)).map(([id]) => id);
      // In production per GitHub, and no issue of it followed by issue-miner any more (merged
      // without a release record, or released): live, not "on its way".
      const followed = g.lcs.some((lc) => ['release-waiting', 'release-monitoring'].includes(lc.state));
      const live = Boolean(g.stages.at(-1)?.deployed) && !followed;
      g.status = g.lcs.some((lc) => lc.state === 'release-failed' || lc.state === 'release-fixing') ? 'failed'
        : g.lcs.every((lc) => lc.state === 'released') ? (g.unchecked.length ? 'unchecked' : 'shipped')
        : live ? 'live'
        : g.stages.find((s) => s.status !== 'done')?.status ?? 'shipped';
      delete g.lcs; delete g.entries;
      out.push(g);
    }
  }
  markSuperseded(out);
  const order = { failed: 0, deploying: 1, watching: 2, deployed: 3, waiting: 4, todo: 5, live: 6, unchecked: 7, shipped: 8 };
  out.sort((a, b) => (order[a.status] - order[b.status]) || String(b.at ?? '~').localeCompare(String(a.at ?? '~')));
  return { releases: out };
}
