import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { writeJsonAtomic } from './fsutil.js';

const OVERRIDE_PATH = () => resolve(STATE_DIR, 'usage-override.json');

/** The usage-gate override (TUI: U): { until (ms), setAt } while it lasts, else null. */
export function readUsageOverride(now = Date.now()) {
  try {
    const o = JSON.parse(readFileSync(OVERRIDE_PATH(), 'utf8'));
    return Number.isFinite(o?.until) && o.until > now ? o : null;
  } catch { return null; }
}

/** Ignore the usage thresholds until `until` (ms): every watcher and the TUI read it. */
export function setUsageOverride(until, now = Date.now()) {
  writeJsonAtomic(OVERRIDE_PATH(), { until, setAt: new Date(now).toISOString() });
}

export function clearUsageOverride() {
  try { unlinkSync(OVERRIDE_PATH()); return true; } catch { return false; }
}

/**
 * Claude plan usage: the 5-hour and 7-day rate-limit windows, as Claude Code itself
 * reports them. Two sources, the most recent observation wins:
 *
 *   1. issue-miner's own headless sessions: `claude -p --output-format stream-json`
 *      logs a `rate_limit_event` with both windows (`unifiedWindows`: utilization 0–1,
 *      resetsAt, status) to state/logs/<ID>-<ts>.log.
 *   2. claude-statusbar's cache (github.com/leeguooooo/claude-code-usage-bar), if
 *      installed: ~/.cache/claude-statusbar/quota/*.json holds the `rate_limits` Claude
 *      Code hands to the status line of interactive sessions. Fresher when you work
 *      interactively and no issue-miner session is running.
 *
 * Returns { fiveHour, sevenDay, at, source } (a window: { pct, resetsAt, status }; a
 * window whose reset time has passed reads 0%), or null when nothing was observed.
 */

const LOG_DIR = () => resolve(STATE_DIR, 'logs');
const STATUSBAR_QUOTA_DIR = () => process.env.ISSUE_MINER_STATUSBAR_CACHE ?? join(homedir(), '.cache', 'claude-statusbar', 'quota');
const RECENT_LOGS = 8; // newest session logs to look at
const MARKER = '"type":"rate_limit_event"';

// Per-log scan state, so a long-lived watch / TUI only reads what was appended since.
const scanned = new Map(); // path → { offset, latest: { info, at } | null }

function readFrom(path, offset, size) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    const end = buf.lastIndexOf(0x0a) + 1; // complete lines only
    return { text: buf.subarray(0, end).toString('utf8'), offset: offset + end };
  } finally {
    closeSync(fd);
  }
}

/** The newest rate_limit_event of one session log, scanning only new bytes. */
function latestInLog(path) {
  let st;
  try { st = statSync(path); } catch { return null; }
  const prev = scanned.get(path) ?? { offset: 0, latest: null };
  if (st.size <= prev.offset) return prev.latest;
  const { text, offset } = readFrom(path, prev.offset, st.size);
  let latest = prev.latest;
  // The last parsable event in the new bytes, walking back from the end.
  for (let i = text.lastIndexOf(MARKER); i !== -1; i = i > 0 ? text.lastIndexOf(MARKER, i - 1) : -1) {
    const line = text.slice(text.lastIndexOf('\n', i) + 1, text.indexOf('\n', i));
    try {
      const info = JSON.parse(line).rate_limit_info;
      if (info?.unifiedWindows) { latest = { info, at: st.mtimeMs }; break; }
    } catch { /* partial or foreign line */ }
  }
  scanned.set(path, { offset, latest });
  return latest;
}

const fromEvent = (w) => (w ? { pct: Math.round((w.utilization ?? 0) * 100), resetsAt: w.resetsAt ?? null, status: w.status ?? null } : null);

function fromSessionLogs() {
  let files;
  try {
    files = readdirSync(LOG_DIR())
      .filter((f) => f.endsWith('.log'))
      .map((f) => { const p = join(LOG_DIR(), f); try { return { p, m: statSync(p).mtimeMs }; } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.m - a.m)
      .slice(0, RECENT_LOGS);
  } catch { return null; }
  let best = null;
  for (const { p } of files) {
    const hit = latestInLog(p);
    if (hit && (!best || hit.at > best.at)) best = hit;
  }
  if (!best) return null;
  const w = best.info.unifiedWindows;
  return { fiveHour: fromEvent(w.five_hour), sevenDay: fromEvent(w.seven_day), at: best.at, source: 'sessions' };
}

const fromStatusbar = (w) => (w ? { pct: Math.round(w.used_percentage ?? 0), resetsAt: w.resets_at ?? null, status: null } : null);

function fromStatusbarCache() {
  const dir = STATUSBAR_QUOTA_DIR();
  if (!existsSync(dir)) return null;
  let best = null;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (d?.rate_limits && (!best || d.ts > best.ts)) best = d;
    } catch { /* being rewritten */ }
  }
  if (!best) return null;
  return { fiveHour: fromStatusbar(best.rate_limits.five_hour), sevenDay: fromStatusbar(best.rate_limits.seven_day), at: best.ts * 1000, source: 'claude-statusbar' };
}

/** A window past its reset time starts over at 0%. */
function settle(w, now) {
  if (!w) return null;
  return w.resetsAt && w.resetsAt * 1000 <= now ? { pct: 0, resetsAt: null, status: 'allowed' } : w;
}

export function readUsage({ now = Date.now() } = {}) {
  const found = [fromSessionLogs(), fromStatusbarCache()].filter(Boolean).sort((a, b) => b.at - a.at);
  const u = found[0];
  if (!u) return null;
  return { ...u, fiveHour: settle(u.fiveHour, now), sevenDay: settle(u.sevenDay, now) };
}

/** "green" < 70% ≤ "yellow" < 90% ≤ "red"; a rejected window is red whatever its %. */
export function usageTone(w) {
  if (!w) return null;
  if (w.status && w.status !== 'allowed' && w.status !== 'allowed_warning') return 'red';
  return w.pct >= 90 ? 'red' : w.pct >= 70 ? 'yellow' : 'green';
}

function resetLabel(resetsAt, now) {
  if (!resetsAt) return '';
  const ms = resetsAt * 1000 - now;
  if (ms <= 0) return '';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.round((ms % 3_600_000) / 60_000);
  return h >= 24 ? `${Math.floor(h / 24)}d${h % 24}h` : h ? `${h}h${String(m).padStart(2, '0')}` : `${m}m`;
}

function ageLabel(at, now) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
}

/**
 * Parts for display: [{ label: '5h', text: '21% ↻3h40', tone }, …] plus an age note,
 * e.g. "as of 2m". Renderers color each part by tone.
 */
export function usageParts(u, { now = Date.now() } = {}) {
  if (!u) return null;
  const part = (label, w) => w && {
    label,
    text: `${w.pct}%${w.resetsAt ? ` ↻${resetLabel(w.resetsAt, now)}` : ''}`,
    tone: usageTone(w),
  };
  return {
    windows: [part('5h', u.fiveHour), part('7d', u.sevenDay)].filter(Boolean),
    age: `as of ${ageLabel(u.at, now)} ago`,
    source: u.source,
  };
}

/**
 * Hold new automatic launches while the plan is close to a limit (config `usageGate`):
 * the 5-hour window at `fiveHour`% or more, the 7-day one at `sevenDay`% or more, or
 * Claude reporting a window as rejected. Returns null (go) or
 * { reason, resumesAt (ms, when the blocking window resets; null if unknown) }.
 * No usage data → go.
 */
export function usageGate(gateCfg, { usage = readUsage(), now = Date.now(), override = readUsageOverride(now) } = {}) {
  if (!gateCfg?.enabled || !usage) return null;
  const checks = [
    ['5h', usage.fiveHour, gateCfg.fiveHour],
    ['7d', usage.sevenDay, gateCfg.sevenDay],
  ];
  for (const [label, w, max] of checks) {
    if (!w) continue;
    const rejected = w.status && !['allowed', 'allowed_warning'].includes(w.status);
    // Forced past the threshold (override): only a window Claude itself rejects still holds.
    if (rejected || (!override && Number.isFinite(max) && w.pct >= max)) {
      const resumesAt = w.resetsAt ? w.resetsAt * 1000 : null;
      const until = resumesAt ? ` until ${new Date(resumesAt).toLocaleString('en-GB', { weekday: resumesAt - now > 86_400_000 ? 'short' : undefined, hour: '2-digit', minute: '2-digit', hour12: false })}` : '';
      return {
        reason: `${label} window at ${w.pct}%${rejected ? ` (${w.status})` : ` (limit ${max}%)`}${until}`,
        resumesAt,
      };
    }
  }
  return null;
}
