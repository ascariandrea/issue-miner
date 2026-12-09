/**
 * Timeline of what ran in parallel: per issue (and job), the spans it spent in
 * a working stage — an agent session, QA env creation or a QA run — rebuilt
 * from the `state` events in state/events.jsonl. Used by the TUI's Active tab.
 */

// States where something runs (a session, an env being created, a QA run). Waiting states
// (pr-open, awaiting-approval, on-hold, merged, …) are gaps in the bar.
export const WORKING = new Set([
  'triaging', 'planning', 'coding', 'reviewing', 'fixing', 'opening-pr',
  'qa-briefing', 'qa-provisioning', 'qa-running', 'qa-fixing', 'pr-fixing', 'final-reviewing', 'final-fixing',
]);

/**
 * events: all events (oldest first) · jobs: listJobs() · now: ms · windowMs
 * liveIds: issues with a process right now (active sessions, QA env creation,
 *   QA runs). An issue whose last working state has no process (crashed,
 *   machine slept) ends at its last event instead of running on to now.
 * Returns rows newest-activity first:
 *   [{ id, kind: 'issue'|'job', spans: [{ stage, from, to }], running }]
 * with every span clipped to [now - windowMs, now].
 */
/** A launch logged this long before its state change still belongs to it. */
const LAUNCH_SLACK_MS = 5_000;

export function buildTimeline({ events = [], jobs = [], now = Date.now(), windowMs = 3_600_000, liveIds = null } = {}) {
  const start = now - windowMs;
  const clip = (spans) => spans
    .map((s) => ({ ...s, from: Math.max(s.from, start), to: Math.min(s.to, now) }))
    .filter((s) => s.to > s.from);

  const byId = new Map();
  const lastSeen = new Map();
  const launches = new Map(); // id → [launch times]: when a session / process really started
  const stops = new Map(); // id → [times a session stopped without a state change ("needs you")]
  const push = (m, id, t) => { if (!m.has(id)) m.set(id, []); m.get(id).push(t); };
  for (const e of events) {
    if (e.id) lastSeen.set(e.id, Date.parse(e.at));
    if (e.type === 'launch' && e.id) push(launches, e.id, Date.parse(e.at));
    if (e.type === 'attention' && e.id) push(stops, e.id, Date.parse(e.at));
    if (e.type !== 'state' || !e.to || !e.id) continue;
    if (!byId.has(e.id)) byId.set(e.id, []);
    byId.get(e.id).push({ at: Date.parse(e.at), to: e.to });
  }

  const rows = [];
  for (const [id, changes] of byId) {
    const last = changes.at(-1);
    const running = WORKING.has(last.to) && (!liveIds || liveIds.has(id));
    const spans = [];
    changes.forEach((c, i) => {
      if (!WORKING.has(c.to)) return;
      const end = changes[i + 1]?.at ?? (running ? now : lastSeen.get(id));
      // Bars cover the stage's sessions, not the time in the state: a stage held for a slot or
      // by the usage gate ran nothing, and a session that failed ("needs you", state unchanged)
      // ends there until the next launch. A launch can be logged a moment before its state change.
      const starts = (launches.get(id) ?? []).filter((t) => t >= c.at - LAUNCH_SLACK_MS && t < end);
      starts.forEach((t, k) => {
        const next = starts[k + 1] ?? end;
        const stop = (stops.get(id) ?? []).find((x) => x > t && x < next);
        spans.push({ stage: c.to, from: Math.max(c.at, t), to: stop ?? next });
      });
    });
    const visible = clip(spans);
    if (visible.length) rows.push({ id, kind: 'issue', spans: visible, running, lastAt: Math.max(...visible.map((s) => s.to)) });
  }

  for (const j of jobs) {
    const from = Date.parse(j.createdAt);
    const finished = j.state === 'done' || j.state === 'failed';
    const to = finished ? Date.parse(j.updatedAt ?? j.createdAt) : now;
    const visible = clip([{ stage: j.kind === 'qa' ? 'qa-running' : 'reviewing', from, to }]);
    if (visible.length) rows.push({ id: j.id, kind: 'job', spans: visible, running: !finished, lastAt: visible[0].to });
  }

  return rows.sort((a, b) => (b.running - a.running) || (b.lastAt - a.lastAt));
}

/**
 * One row as `width` cells: [{ stage|null, n }] runs of equal cells, so the
 * TUI renders a handful of colored segments instead of one Text per cell.
 * A cell takes the stage that covers most of it.
 */
export function rowCells(spans, { now = Date.now(), windowMs = 3_600_000, width = 60 } = {}) {
  const start = now - windowMs;
  const cell = windowMs / width;
  const runs = [];
  for (let i = 0; i < width; i += 1) {
    const a = start + i * cell;
    const b = a + cell;
    let best = null;
    let bestCover = 0;
    for (const s of spans) {
      const cover = Math.min(b, s.to) - Math.max(a, s.from);
      if (cover > bestCover) { best = s.stage; bestCover = cover; }
    }
    // A span shorter than a cell still shows up (a quick session is visible at 8h).
    const stage = bestCover > 0 ? best : null;
    const prev = runs.at(-1);
    if (prev && prev.stage === stage) prev.n += 1;
    else runs.push({ stage, n: 1 });
  }
  return runs;
}

/** How many sessions/processes overlapped at the busiest moment of the window. */
export function peakParallel(rows) {
  const points = rows.flatMap((r) => r.spans.flatMap((s) => [[s.from, 1], [s.to, -1]]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let peak = 0;
  for (const [, d] of points) { cur += d; peak = Math.max(peak, cur); }
  return peak;
}
