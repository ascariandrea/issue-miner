import { basename } from 'node:path';

/**
 * Where time and money go, per stage (`issue-miner stats`): the baseline the architecture
 * review measures every change against (docs/architecture-review.md).
 *
 *   sessions / cost: one per `launch` event with a log (deduped by log path), costed with the
 *   log's last `total_cost_usd` (QA runs: their agent log); pending = no cost yet.
 *   time: gaps between consecutive lifecycle `history` entries, attributed to the earlier state.
 *   reviews per issue: review sessions (incl. re-reviews) / issues with a coding session.
 *
 * Pure: the caller passes events, lifecycle and the cost lookup.
 */

const REVIEW_STAGES = new Set(['reviewing', 're-reviewing']);

/** The repo an event / lifecycle id belongs to (checkout dir name), or null. */
export function repoOf(id, lifecycle) {
  const top = lifecycle[id]?.repoTop ?? lifecycle[id?.replace(/-qa-report$/, '')]?.repoTop;
  return top ? basename(top) : null;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/**
 * { since, sessions, cost, pending, stages: [{ stage, sessions, cost, pending, avgCost,
 *   share, n, medianMin, p90Min }], reviewsPerIssue, codedIssues }
 */
export function computeStats({ events = [], lifecycle = {}, since = null, repo = null, costOf = () => null } = {}) {
  const inRepo = (id) => !repo || repoOf(id, lifecycle) === repo;
  const stages = new Map();
  const row = (stage) => {
    if (!stages.has(stage)) stages.set(stage, { stage, sessions: 0, cost: 0, pending: 0, durations: [] });
    return stages.get(stage);
  };

  const seen = new Set();
  const coded = new Set();
  let reviews = 0;
  for (const e of events) {
    if (e.type !== 'launch' || !e.logPath || !e.stage || !e.id) continue;
    if (e.stage === 'qa-provisioning') continue; // env creation: timed below, no agent cost
    if (since && e.at < since) continue;
    if (!inRepo(e.id) || seen.has(e.logPath)) continue;
    seen.add(e.logPath);
    const stage = e.variant ?? e.stage;
    const r = row(stage);
    r.sessions += 1;
    const c = costOf(e);
    if (c == null) r.pending += 1; else r.cost += c;
    if (e.stage === 'coding') coded.add(e.id);
    if (REVIEW_STAGES.has(e.stage)) reviews += 1;
  }

  for (const [id, lc] of Object.entries(lifecycle)) {
    if (!inRepo(id)) continue;
    const h = lc.history ?? [];
    for (let i = 0; i < h.length - 1; i++) {
      if (since && h[i + 1].at < since) continue;
      const ms = Date.parse(h[i + 1].at) - Date.parse(h[i].at);
      if (Number.isFinite(ms) && ms >= 0) row(h[i].state).durations.push(ms / 60_000);
    }
  }

  const total = [...stages.values()].reduce((s, r) => s + r.cost, 0);
  const out = [...stages.values()].map((r) => {
    const d = [...r.durations].sort((a, b) => a - b);
    return {
      stage: r.stage,
      sessions: r.sessions,
      cost: r.cost,
      pending: r.pending,
      avgCost: r.sessions - r.pending ? r.cost / (r.sessions - r.pending) : null,
      share: total ? r.cost / total : 0,
      n: d.length,
      medianMin: quantile(d, 0.5),
      p90Min: quantile(d, 0.9),
    };
  }).sort((a, b) => b.cost - a.cost || (b.medianMin ?? 0) * b.n - (a.medianMin ?? 0) * a.n);

  return {
    since,
    repo,
    sessions: out.reduce((s, r) => s + r.sessions, 0),
    cost: total,
    pending: out.reduce((s, r) => s + r.pending, 0),
    stages: out,
    codedIssues: coded.size,
    reviewsPerIssue: coded.size ? reviews / coded.size : null,
  };
}

const money = (v) => (v == null ? '' : `$${v.toFixed(v < 10 ? 2 : 0)}`);
const mins = (v) => (v == null ? '' : v < 60 ? `${v.toFixed(1)}m` : `${(v / 60).toFixed(1)}h`);

/** Plain-text table for the terminal. */
export function formatStats(s) {
  const head = ['stage', 'sessions', 'cost', 'share', 'avg', 'time n', 'median', 'p90'];
  const rows = s.stages.map((r) => [
    r.stage,
    r.sessions ? String(r.sessions) + (r.pending ? ` (${r.pending}…)` : '') : '',
    r.sessions ? money(r.cost) : '',
    r.sessions && r.share ? `${Math.round(r.share * 100)}%` : '',
    money(r.avgCost),
    r.n ? String(r.n) : '',
    mins(r.medianMin),
    mins(r.p90Min),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  return [
    `${s.since ? `since ${s.since.slice(0, 16).replace('T', ' ')}` : 'all time'}${s.repo ? ` · repo ${s.repo}` : ''}`
      + ` · ${s.sessions} sessions · ${money(s.cost)}${s.pending ? ` (+${s.pending} without a cost yet)` : ''}`
      + ` · reviews per coded issue: ${s.reviewsPerIssue == null ? '–' : s.reviewsPerIssue.toFixed(2)} (${s.codedIssues} issues)`,
    '',
    line(head),
    ...rows.map(line),
  ].join('\n');
}
