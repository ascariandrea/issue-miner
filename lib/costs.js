import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readEventsSince } from './events.js';
import { qaRunIdFromLog, qaRunsDir } from './qa-tests.js';

/**
 * What an issue (or a one-off job) cost: the sum of its sessions' `total_cost_usd`,
 * as Claude Code reports it when a session ends (the API price of the tokens used;
 * on a subscription plan it is an estimate, not a bill).
 *
 * Sessions come from the activity feed's `launch` events: every agent stage, the QA
 * report sessions, and QA runs, whose agent log (<runs dir>/<run id>/events.jsonl)
 * is found through the "QA run <id> started" line of the QA log. A session still
 * running, or killed before it ended, has no cost yet.
 */

const TAIL_BYTES = 64 * 1024; // the result line is at the end, followed by a few on-exit lines
const COST = /"total_cost_usd":\s*(-?[0-9.]+(?:e-?\d+)?)/g;

const costCache = new Map(); // path → { size, cost }

/** The last `total_cost_usd` in a stream-json log, or null (still running / never ended). */
export function logCost(path) {
  if (!path || !existsSync(path)) return null;
  const { size } = statSync(path);
  const hit = costCache.get(path);
  if (hit && hit.size === size) return hit.cost;
  const start = Math.max(0, size - TAIL_BYTES);
  const fd = openSync(path, 'r');
  let text;
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
  let cost = null;
  for (const m of text.matchAll(COST)) cost = Number(m[1]);
  costCache.set(path, { size, cost: Number.isFinite(cost) ? cost : null });
  return costCache.get(path).cost;
}

/** The QA run's own agent log behind a QA log (run.sh-style "QA run <id> started"), or null. */
export function qaAgentLog(qaLogPath) {
  const runId = qaRunIdFromLog(qaLogPath);
  return runId ? join(qaRunsDir(), runId, 'events.jsonl') : null;
}

// Launch events, read incrementally: id → [{ at, stage, logPath }].
let feedOffset = 0;
const launches = new Map();
function launchesOf(id) {
  const { events, offset } = readEventsSince(feedOffset);
  if (offset < feedOffset) { launches.clear(); feedOffset = 0; return launchesOf(id); } // feed rotated
  feedOffset = offset;
  for (const e of events) {
    if (e.type !== 'launch' || !e.logPath || !e.id || e.stage === 'qa-provisioning') continue;
    if (!launches.has(e.id)) launches.set(e.id, []);
    const list = launches.get(e.id);
    if (!list.some((l) => l.logPath === e.logPath)) list.push({ at: e.at, stage: e.stage ?? null, logPath: e.logPath });
  }
  return launches.get(id) ?? [];
}

/**
 * { total, known, pending, sessions: [{ at, stage, logPath, cost }] } for an issue or
 * job id; `pending` counts sessions with no cost yet (running, or killed). The QA
 * report sessions are launched as "<ID>-qa-report" and counted with the issue.
 */
export function issueCost(id) {
  const sessions = [...launchesOf(id), ...launchesOf(`${id}-qa-report`)]
    .map((l) => ({ ...l, cost: logCost(l.stage === 'qa-running' ? qaAgentLog(l.logPath) : l.logPath) }))
    .sort((a, b) => a.at.localeCompare(b.at));
  const known = sessions.filter((s) => s.cost != null);
  return {
    total: known.reduce((sum, s) => sum + s.cost, 0),
    known: known.length,
    pending: sessions.length - known.length,
    sessions,
  };
}

/** Cost per stage: [{ stage, cost, sessions }] in first-seen order. */
export function costByStage(c) {
  const byStage = new Map();
  for (const s of c.sessions) {
    const k = s.stage ?? '?';
    const cur = byStage.get(k) ?? { stage: k, cost: 0, sessions: 0, pending: 0 };
    cur.sessions += 1;
    if (s.cost != null) cur.cost += s.cost; else cur.pending += 1;
    byStage.set(k, cur);
  }
  return [...byStage.values()];
}

/** "$1.23" / "$0.07"; "" when nothing is known yet. `+` marks sessions still without a cost. */
export function formatCost(c, { pendingMark = true } = {}) {
  if (!c || (!c.known && !c.pending)) return '';
  const amount = c.known ? `$${c.total.toFixed(2)}` : '$…';
  return pendingMark && c.pending && c.known ? `${amount}+` : amount;
}
