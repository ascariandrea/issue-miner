import chalk from 'chalk';
import { existsSync, readFileSync } from 'node:fs';
import { readUsage, usageParts } from '../usage.js';
import { hyperlink, prLink, linkifyPrUrls } from '../links.js';
import { loadLifecycle } from '../lifecycle.js';
import { readQaTests, qaRunIdFromLog, formatTestCounts } from '../qa-tests.js';
import { displayId } from '../jobs.js';

export function getFlag(args, name, fallback) {
  const direct = args.find((a) => a.startsWith(`${name}=`));
  if (direct) return direct.split('=')[1];
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return fallback;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** "3h" | "45m" | "2d" | ISO date → ISO timestamp. */
export function parseSince(value) {
  const m = /^(\d+)([mhd])$/.exec(value ?? '');
  if (m) return new Date(Date.now() - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]).toISOString();
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`--since: expected 45m / 3h / 2d or a date, got "${value}"`);
  return d.toISOString();
}

/** "45m" / "2h" / "1d" → ms. */
export function parseDuration(value) {
  const m = /^(\d+)(s|m|h|d)$/.exec(String(value ?? ''));
  if (!m) throw new Error(`expected a duration like 90s / 45m / 2h / 1d, got "${value}"`);
  return Number(m[1]) * { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
}

export function truncateText(str, n) {
  const t = String(str ?? '').replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export function clock(iso) {
  return new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
}

// "ENG-1058" linked to its Linear issue, padded to a column.
export function issueCell(id, lc, width = 9) {
  const text = displayId(id);
  return hyperlink(chalk.bold(text), lc?.url, { fallback: false }) + ' '.repeat(Math.max(1, width - text.length));
}

// The issue's PR as a clickable "web#1234", or '' before it has one.
export function prCell(lc, opts) {
  return lc?.prUrl ? chalk.magenta(prLink(lc.prUrl, opts)) : '';
}

/** "tests 3✓ 1✘" for the QA run whose log is `logPath`, '' before any result. */
export function testsCell(id, logPath) {
  const st = readQaTests(id);
  const text = st && st.runId === qaRunIdFromLog(logPath) ? formatTestCounts(st) : '';
  return text ? `${chalk.bold(text)}  ` : '';
}

export function lastLine(path) {
  if (!path || !existsSync(path)) return null;
  const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
  return lines.at(-1) ?? null;
}

/** "5h 23% ↻3h16 · 7d 67% ↻2d20h", colored by how close each window is to its limit. '' when unknown. */
export function usageCell({ withAge = false } = {}) {
  const parts = usageParts(readUsage());
  if (!parts) return '';
  const text = parts.windows.map((w) => `${chalk.dim(w.label)} ${chalk[w.tone](w.text)}`).join(chalk.dim(' · '));
  return withAge ? `${text}  ${chalk.dim(`(${parts.age}, from ${parts.source})`)}` : text;
}

export const EVENT_STYLE = {
  state: { icon: '→', color: chalk.cyan },
  launch: { icon: '▶', color: chalk.green },
  attention: { icon: '⚠', color: chalk.red.bold },
  error: { icon: '✗', color: chalk.red },
  info: { icon: '·', color: chalk.dim },
  linear: { icon: '⇢', color: chalk.magenta },
  test: { icon: '·', color: chalk.white },
};

export const TEST_COLOR = { passed: chalk.green, failed: chalk.red, flaky: chalk.yellow };

export function printEvent(e, lifecycle = loadLifecycle()) {
  const base = EVENT_STYLE[e.type] ?? EVENT_STYLE.info;
  const style = e.type === 'test' ? { ...base, color: TEST_COLOR[e.status] ?? base.color } : base;
  const lc = lifecycle[e.id];
  // Plain-text output (no TTY) gets the full PR url once, in the "PR opened" event.
  const pr = prCell(lc, { fallback: false });
  console.log(`${chalk.dim(clock(e.at))} ${issueCell(e.id, lc)}${pr ? `${pr} ` : ''}${style.color(`${style.icon} ${linkifyPrUrls(e.msg)}`)}`);
}

export function pidAlive(pid) {
  if (!pid) return null;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}
