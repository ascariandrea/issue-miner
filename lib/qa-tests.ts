import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { writeJsonAtomic, withLock } from './fsutil.js';
import { logEvent } from './events.js';
import { loadLifecycle } from './lifecycle.js';
import { listJobs, FINISHED as JOB_FINISHED } from './jobs.js';

export type TestStatus = 'passed' | 'failed' | 'flaky';

/** One Playwright test's result in a run's output. */
export interface TestResult { file: string; title: string; status: TestStatus; duration?: string }

/** A test as the tracker keeps it: its results in order. */
export interface TrackedTest { file: string; title: string; history: TestStatus[]; duration?: string | null; at?: string }

/** state/qa/<ID>.tests.json */
export interface QaTestsTracker {
  runId: string;
  offset: number;
  pending: Record<string, true>;
  tests: Record<string, TrackedTest>;
}

/** Playwright's summary lines: "3 passed", "1 failed"… */
type PlaywrightCount = 'passed' | 'failed' | 'flaky' | 'skipped' | 'did not run' | 'interrupted';

/**
 * Per-test progress of a running E2E QA run.
 *
 * For QA runs whose agent runs Playwright through its Bash tool: when the QA
 * log names its run ("QA run <run-id> started"), each `pnpm test …` result lands
 * in that run's Claude stream-json log, <runs dir>/<run-id>/events.jsonl (runs dir:
 * ISSUE_MINER_QA_RUNS_DIR, default ~/.claude/qa-runs), long before the final report. syncQaTests() reads that log incrementally,
 * parses the Playwright summaries and logs one `test` event per test whose
 * result changed. It is idempotent and locked, so watch, `logs -f` and the TUI
 * can all call it.
 *
 * Tracker state: state/qa/<ID>.tests.json
 *   { runId, offset, pending: { <tool_use_id>: true },
 *     tests: { "<file>::<title>": { file, title, history: ['failed', 'passed'], at } } }
 */

const QA_STATE_DIR = resolve(STATE_DIR, 'qa');
/** Where QA runs keep their agent's stream-json log: <dir>/<run id>/events.jsonl. */
export const qaRunsDir = () => process.env.ISSUE_MINER_QA_RUNS_DIR || join(homedir(), '.claude', 'qa-runs');
const runsDir = qaRunsDir;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const TEST_CMD = /\b(pnpm( run)? test|playwright test|npx playwright)\b/;
const TEST_REF = /\[([^\]]+)\] › (.+?):\d+:\d+ › (.+?)(?:\s+─+)?\s*$/;
const BEGIN = /^\[\d+\/\d+\] /;
const FAILURE_HEADER = /^\s+\d+\) /;
const COUNT = /^\s+(\d+) (passed|failed|flaky|skipped|did not run|interrupted)(?: \(([^)]+)\))?\s*$/;

const keyOf = (t: { file: string; title: string }) => `${t.file}::${t.title}`;

/**
 * One Playwright (list/line reporter) output → per-test results, or null when
 * it has no summary (still running, timed out, killed).
 *   { tests: [{ file, title, status: passed|failed|flaky, duration? }], counts }
 * A test that began but is in no list counts as passed while the "N passed"
 * budget lasts; after a failure in serial mode the rest "did not run".
 */
export function parsePlaywrightOutput(text: unknown): { tests: TestResult[]; counts: Partial<Record<PlaywrightCount, number>> } | null {
  type Test = { file: string; title: string };
  type Listed = 'failed' | 'flaky' | 'interrupted';
  const lines = String(text ?? '').replace(/\r/g, '').split('\n').map((l) => l.replace(ANSI, ''));
  const begun = new Map<string, Test>();
  const listed: Record<Listed, Map<string, Test>> = { failed: new Map(), flaky: new Map(), interrupted: new Map() };
  const headers = new Map<string, Test>();
  const counts: Partial<Record<PlaywrightCount, number>> = {};
  let duration: string | null = null;
  let section: Listed | null = null;
  for (const line of lines) {
    const count = COUNT.exec(line);
    if (count) {
      const what = count[2] as PlaywrightCount;
      counts[what] = Number(count[1]);
      if (what === 'passed' && count[3]) duration = count[3];
      section = what in listed ? (what as Listed) : null;
      continue;
    }
    const ref = TEST_REF.exec(line);
    if (!ref) {
      if (line.trim() && !/^\s{4}/.test(line)) section = null;
      continue;
    }
    const test: Test = { file: ref[2] ?? '', title: (ref[3] ?? '').trim() };
    if (BEGIN.test(line)) begun.set(keyOf(test), test);
    else if (FAILURE_HEADER.test(line)) headers.set(keyOf(test), test);
    else if (section && /^\s{4}\[/.test(line)) listed[section].set(keyOf(test), test);
  }
  if (!Object.keys(counts).length) return null;
  // The failure list at the end can be cut off; the numbered headers are not.
  if (counts.failed && !listed.failed.size) {
    for (const [k, t] of headers) if (!listed.flaky.has(k)) listed.failed.set(k, t);
  }
  const tests: TestResult[] = [];
  let passBudget = counts.passed ?? 0;
  for (const [k, t] of begun) {
    if (listed.failed.has(k) || listed.interrupted.has(k)) tests.push({ ...t, status: 'failed' });
    else if (listed.flaky.has(k)) tests.push({ ...t, status: 'flaky' });
    else if (passBudget > 0) { passBudget -= 1; tests.push({ ...t, status: 'passed' }); }
  }
  for (const status of ['failed', 'flaky'] as const) {
    for (const [k, t] of listed[status]) if (!begun.has(k)) tests.push({ ...t, status });
  }
  const only = tests.length === 1 ? tests[0] : undefined;
  if (only?.status === 'passed' && duration) only.duration = duration;
  return { tests, counts };
}

/** The run id the QA run prints ("QA run <id> started …"), or null before it starts. */
export function qaRunIdFromLog(logPath: string | null | undefined): string | null {
  if (!logPath || !existsSync(logPath)) return null;
  return /^QA run (\S+) started/m.exec(readFileSync(logPath, 'utf8'))?.[1] ?? null;
}

const trackerPath = (identifier: string) => resolve(QA_STATE_DIR, `${identifier}.tests.json`);

export function readQaTests(identifier: string): QaTestsTracker | null {
  try { return JSON.parse(readFileSync(trackerPath(identifier), 'utf8')) as QaTestsTracker; } catch { return null; }
}

function readFrom(path: string, offset: number): { text: string; offset: number } {
  const size = statSync(path).size;
  if (size <= offset) return { text: '', offset };
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  const end = buf.lastIndexOf(0x0a) + 1; // complete lines only
  return { text: buf.subarray(0, end).toString('utf8'), offset: offset + end };
}

const blockText = (content: unknown): string => (Array.isArray(content) ? content.map((c: { text?: string } | null) => c?.text ?? '').join('') : String(content ?? ''));

const MARK: Record<string, string> = { passed: '✓', failed: '✘', flaky: '≈' };

/** "✓ 5. admin apply … (49.4s)" / "✘→✓ 2b. giftcard rules …" */
export function describeTestChange(test: Pick<TrackedTest, 'history' | 'title' | 'duration'>): string {
  const marks = test.history.slice(-4).map((s) => MARK[s] ?? '?').join('→');
  const title = test.title.length > 100 ? `${test.title.slice(0, 99)}…` : test.title;
  return `QA ${marks} ${title}${test.duration ? ` (${test.duration})` : ''}`;
}

/**
 * Read what the run logged since last time; log a `test` event per test whose
 * result changed. Returns the tracker state (null when there is no run yet).
 */
export function syncQaTests(identifier: string, qaLogPath: string | null | undefined): QaTestsTracker | null {
  const runId = qaRunIdFromLog(qaLogPath);
  if (!runId) return readQaTests(identifier);
  const events = join(runsDir(), runId, 'events.jsonl');
  if (!existsSync(events)) return readQaTests(identifier);
  mkdirSync(QA_STATE_DIR, { recursive: true });
  const path = trackerPath(identifier);
  try {
    return withLock(path, () => {
      let st = readQaTests(identifier);
      if (!st || st.runId !== runId) st = { runId, offset: 0, pending: {}, tests: {} };
      const { text, offset } = readFrom(events, st.offset);
      if (!text) return st;
      for (const line of text.split('\n')) {
        if (!line) continue;
        type Block = { type?: string; name?: string; id?: string; tool_use_id?: string; input?: { command?: string; run_in_background?: boolean }; content?: unknown };
        let e: { message?: { content?: Block[] }; timestamp?: string } | null;
        try { e = JSON.parse(line); } catch { continue; }
        const content = e?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const b of content) {
          if (b?.type === 'tool_use' && b.name === 'Bash' && b.id && TEST_CMD.test(b.input?.command ?? '') && !b.input?.run_in_background) {
            st.pending[b.id] = true;
          } else if (b?.type === 'tool_result' && b.tool_use_id && st.pending[b.tool_use_id]) {
            delete st.pending[b.tool_use_id];
            const parsed = parsePlaywrightOutput(blockText(b.content));
            for (const t of parsed?.tests ?? []) {
              const k = keyOf(t);
              const prev: TrackedTest = st.tests[k] ?? { file: t.file, title: t.title, history: [] };
              const changed = prev.history.at(-1) !== t.status;
              const next: TrackedTest = { ...prev, history: changed ? [...prev.history, t.status] : prev.history, duration: t.duration ?? null, at: e?.timestamp ?? new Date().toISOString() };
              st.tests[k] = next;
              if (changed) logEvent(identifier, 'test', describeTestChange(next), { stage: 'qa-running', status: t.status, runId });
            }
          }
        }
      }
      st.offset = offset;
      writeJsonAtomic(path, st);
      return st;
    });
  } catch {
    return readQaTests(identifier); // lock busy: the other process is syncing
  }
}

/** Latest result per test: { passed, failed, flaky }. */
export function qaTestCounts(st: Pick<QaTestsTracker, 'tests'> | null | undefined): Record<TestStatus, number> {
  const counts: Record<TestStatus, number> = { passed: 0, failed: 0, flaky: 0 };
  for (const t of Object.values(st?.tests ?? {})) {
    const last = t.history.at(-1);
    if (last && last in counts) counts[last] += 1;
  }
  return counts;
}

/** "tests 3✓ 1✘" for status lines, '' before any result. */
export function formatTestCounts(st: Pick<QaTestsTracker, 'tests'> | null | undefined): string {
  const c = qaTestCounts(st);
  const parts = [c.passed && `${c.passed}✓`, c.failed && `${c.failed}✘`, c.flaky && `${c.flaky}≈`].filter(Boolean);
  return parts.length ? `tests ${parts.join(' ')}` : '';
}

/** Running QA runs, issues and jobs: [{ id, logPath }]. */
export function runningQaRuns(): { id: string; logPath: string }[] {
  const runs: { id: string; logPath: string }[] = [];
  for (const [id, lc] of Object.entries(loadLifecycle())) {
    if (lc.state === 'qa-running' && lc.qa?.logPath) runs.push({ id, logPath: lc.qa.logPath });
  }
  for (const job of listJobs()) {
    if (!JOB_FINISHED.has(job.state) && job.phase === 'qa-running' && job.qa?.logPath) runs.push({ id: job.id, logPath: job.qa.logPath });
  }
  return runs;
}

/** Sync every running QA run; never throws (the feed is best-effort). */
export function syncRunningQaTests(inScope: (id: string) => boolean = () => true): void {
  for (const r of runningQaRuns()) {
    if (!inScope(r.id)) continue;
    try { syncQaTests(r.id, r.logPath); } catch { /* best-effort */ }
  }
}
