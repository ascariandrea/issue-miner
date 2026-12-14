import { execFile } from 'node:child_process';
import { repoOfPr } from './release.js';

/**
 * The release pad of Issue Miner Town: issue-miner's merged issues grouped by the release that
 * ships them, with every PR in that release (from the GitHub release notes, or the pending
 * release-please PR for the next one) and how far the release got through cfg.release.stages.
 *
 * { releases: [{ key, repo, kind: 'tag' | 'next', tag, title, url, at, status, stages: [{ name,
 *   status }], prs: [{ number, title, url, issue }], issues: [id] }] }
 */

const TTL_MS = 5 * 60_000;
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
const RANK = { failed: 0, deploying: 1, watching: 2, waiting: 3, todo: 4, done: 5 };
const worst = (list) => list.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), 'done');

export function makeReleaseCache() { return new Map(); }

async function cached(cache, key, now, load) {
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const value = await load();
  cache.set(key, { at: now, value });
  return value;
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
      g.issues.push(id); g.lcs.push(lc);
      const mine = g.prs.find((p) => p.number === n);
      if (mine) mine.issue = id;
      else g.prs.unshift({ number: n, title: lc.title ?? id, url: lc.prUrl, issue: id });
    }
    for (const g of groups.values()) {
      const per = stages.map((_, i) => worst(g.lcs.map((lc) => stageStatus(lc, stages, i))));
      // A tag cut means the release stage's wait for it is over, whatever an issue still says.
      g.stages = stages.map((s, i) => ({ name: s.name, status: per[i] === 'waiting' && g.kind === 'tag' ? 'deploying' : per[i] }));
      g.status = g.lcs.some((lc) => lc.state === 'release-failed' || lc.state === 'release-fixing') ? 'failed'
        : g.lcs.every((lc) => lc.state === 'released') ? 'shipped'
        : g.stages.find((s) => s.status !== 'done')?.status ?? 'shipped';
      delete g.lcs;
      out.push(g);
    }
  }
  const order = { failed: 0, deploying: 1, watching: 2, waiting: 3, todo: 4, shipped: 5 };
  out.sort((a, b) => (order[a.status] - order[b.status]) || String(b.at ?? '~').localeCompare(String(a.at ?? '~')));
  return { releases: out };
}
