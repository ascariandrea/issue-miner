import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, copyFileSync, chmodSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_DIR, WORKSPACE_ROOT, PKG_ROOT, CLI_BIN } from './config.js';
import { spawnDetached } from './spawner.js';

export type QaVerdict = 'PASS' | 'FAIL' | 'PARTIAL' | 'BLOCKED' | 'ERROR';

/** What a briefing session writes to state/qa/<ID>.brief.json; adapter fields kept as they are. */
export interface QaBrief {
  mode?: 'brief' | 'skip' | 'blocked' | string;
  brief?: string;
  reason?: string;
  needs?: unknown;
  [adapterField: string]: unknown;
}

export type BriefCheck =
  | { ok: true; brief: string; raw: QaBrief }
  | { ok: false; skip: boolean; blocked?: true; reason: string };

/** A QA run's log, parsed (state/qa/<ID>.result.json). */
export interface QaRunResult {
  exitCode: number | null;
  verdict: QaVerdict | string;
  /** What the agent graded it, when the run was turned BLOCKED (env-blocked scenarios). */
  agentVerdict?: string | null;
  blockedReason: string | null;
  runDir: string | null;
  specFiles: number;
  report: string;
  logPath: string;
  at: string;
  [more: string]: unknown;
}

/** Scenario counts from a QA report, plus the first not-testable / blocked reason. */
export interface ScenarioStats { pass: number; fail: number; notTestable: number; blocked: number; firstGap: string | null }

/**
 * E2E QA stage — the generic half. Where and how a PR is tested is up to the
 * configured QA adapter (lib/qa-adapter.js, `qa.adapter`); the core owns the
 * stages and the files they exchange:
 *
 *   qa-briefing     — a session writes the brief to state/qa/<ID>.brief.json
 *                     (prompt from the adapter); on exit the adapter picks the target
 *   qa-provisioning — optional: the adapter creates an env for the branch, detached,
 *                     and calls `qa-provisioned <ID>` when it is ready
 *   qa-running      — the adapter's QA run, detached; it calls `qa-done <ID>` on
 *                     exit, and its log is parsed into state/qa/<ID>.result.json
 *   qa-fixing       — a session fixes what QA reported and pushes; QA re-runs
 *
 * QA run output protocol (parseQaLog): the run's log ends with
 *   exit=<n>  verdict=<PASS|FAIL|PARTIAL|BLOCKED|?>  artifacts=<run dir>
 *   ----- REPORT -----
 *   <report, with a "- PASS 1. …" / "- FAIL 2. …" scenario list>
 */

const QA_DIR = resolve(STATE_DIR, 'qa');
export const AGENT_BIN = CLI_BIN;

export const QA_STATE_DIR = QA_DIR;

export function ensureDir(): void {
  if (!existsSync(QA_DIR)) mkdirSync(QA_DIR, { recursive: true });
}

export function qaBriefPath(identifier: string): string {
  ensureDir();
  return resolve(QA_DIR, `${identifier}.brief.json`);
}

export function qaResultPath(identifier: string): string {
  ensureDir();
  return resolve(QA_DIR, `${identifier}.result.json`);
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch { return null; }
}

export function readQaBrief(identifier: string): QaBrief | null {
  return readJson<QaBrief>(qaBriefPath(identifier));
}

export function readQaResult(identifier: string): QaRunResult | null {
  return readJson<QaRunResult>(qaResultPath(identifier));
}

export function clearQaBrief(identifier: string): void {
  const p = qaBriefPath(identifier);
  if (existsSync(p)) unlinkSync(p);
}


/**
 * Start a QA process detached: `command args…` with output in a fresh log under
 * state/qa, then `issue-miner <callback> <ID> --rc <rc> --log <log>` when it exits
 * (callback "qa-done" for a run, "qa-provisioned" for an env).
 * Returns { pid, logPath }.
 */
export function spawnQaProcess(
  identifier: string,
  command: string,
  args: string[],
  { callback = 'qa-done', suffix = '', env = process.env, cwd = WORKSPACE_ROOT, shell = false }: {
    callback?: 'qa-done' | 'qa-provisioned' | string;
    suffix?: string;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    shell?: boolean;
  } = {},
): { pid: number | undefined; logPath: string } {
  ensureDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = resolve(QA_DIR, `${identifier}${suffix}-${stamp}.log`);
  // A script of this checkout runs from a copy: bash reads a script as it goes, so editing
  // (or `git pull`ing) it during a 30-minute env creation broke the run mid-way.
  if (!shell && command.startsWith(`${PKG_ROOT}/`) && existsSync(command)) {
    const copy = `${logPath.replace(/\.log$/, '')}.${command.split('/').pop()}`;
    copyFileSync(command, copy);
    chmodSync(copy, 0o755);
    command = copy;
  }
  const run = shell ? 'sh -c "$run" qa "$@"' : '"$run" "$@"';
  const script = [
    'log="$1"; agent_bin="$2"; id="$3"; run="$4"; cb="$5"; shift 5',
    `${run} >"$log" 2>&1`,
    'rc=$?',
    'node "$agent_bin" "$cb" "$id" --rc "$rc" --log "$log" >>"$log" 2>&1',
  ].join('\n');
  const pid = spawnDetached(script, [logPath, AGENT_BIN, identifier, command, callback, ...args], { cwd, env });
  return { pid, logPath };
}

/** Verdicts worth reporting: BLOCKED / ERROR runs get unblocked locally and re-run first. */
export const QA_POSTABLE_VERDICTS = new Set<string>(['PASS', 'FAIL', 'PARTIAL']);

/**
 * The briefing found that QA cannot verify the change here before any env exists (a
 * precondition the test env will not meet and the run may not set): { reason } or null.
 */
export function blockedBrief(b: QaBrief | null | undefined): { reason: string; needs: string[] } | null {
  if (b?.mode !== 'blocked') return null;
  const needs = Array.isArray(b.needs) ? b.needs.filter((n): n is string => typeof n === 'string' && Boolean(n.trim())).map((n) => n.trim()) : [];
  const reason = (typeof b.reason === 'string' && b.reason.trim()) || 'a precondition the test env does not meet';
  return { reason: needs.length ? `${reason} (needs: ${needs.join('; ')})` : reason, needs };
}

/**
 * The generic lifecycle brief: { mode: "brief" | "skip", brief, reason? } plus
 * whatever else the adapter's prompt asked for (kept as is, for the adapter).
 * Returns { ok: true, brief, raw } | { ok: false, skip, reason }.
 */
export function validateBriefText(b: QaBrief | null | undefined): BriefCheck {
  if (!b) return { ok: false, skip: false, reason: 'no brief file written' };
  if (b.mode === 'skip') return { ok: false, skip: true, reason: b.reason || 'skipped by briefing' };
  if (b.mode === 'blocked') return { ok: false, skip: false, blocked: true, reason: blockedBrief(b)?.reason ?? '' };
  if (typeof b.brief !== 'string' || !b.brief.trim()) return { ok: false, skip: false, reason: 'the brief is empty' };
  return { ok: true, brief: b.brief, raw: b };
}

/**
 * Parse run.sh output. It ends with:
 *   exit=<n>  verdict=<PASS|FAIL|BLOCKED|?>  artifacts=<run dir>
 *   ...
 *   ----- REPORT -----
 *   <agent report>
 */
export function parseQaLog(logPath: string, rc: number | null): QaRunResult {
  const text = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const summary = [...text.matchAll(/^exit=(\d+)\s+verdict=(\S+)\s+artifacts=(\S+)/gm)].pop();
  const reportIdx = text.lastIndexOf('----- REPORT -----');
  const report = reportIdx === -1
    ? text.split('\n').slice(-40).join('\n')
    : text.slice(reportIdx + '----- REPORT -----'.length).trim();
  const verdict = summary?.[2] && summary[2] !== '?' ? summary[2] : null;
  // "spec changes: N file(s) → OPEN THE SPEC PR …": the patch holds real specs (not scratch only).
  const head = reportIdx === -1 ? text : text.slice(0, reportIdx);
  const specs = [...head.matchAll(/^spec changes: (\d+) file\(s\) → OPEN THE SPEC PR/gm)].pop();
  // A run stopped before its agent says why on a "BLOCKED: …" line (+ indented detail lines).
  const blockedAt = head.lastIndexOf('\nBLOCKED: ') + 1 || (head.startsWith('BLOCKED: ') ? 0 : -1);
  const blockedLines = blockedAt === -1 ? [] : head.slice(blockedAt + 'BLOCKED: '.length).split('\n');
  const firstLine = blockedLines[0]?.trim();
  // Its detail: the listed items, else (a tool's "Last output:") the lines that say what failed.
  const items = blockedLines.slice(1).filter((l) => /^\s+-\s/.test(l)).map((l) => l.trim());
  // (the "[qa-done] …" / "[attention] …" lines after the run are issue-miner's own, not the run's)
  const errors = blockedLines.slice(1).filter((l) => /error|failed|denied|not found|no such/i.test(l) && !/^\[[a-z-]+\]/.test(l.trim())).map((l) => l.trim());
  const blockedReason = firstLine
    ? [firstLine, ...(items.length ? items : errors.slice(-2))].slice(0, 6).join(' ').slice(0, 600)
    : null;
  // Scenarios BLOCKED (the environment, not the PR, stopped them) and no real FAIL: the run is
  // BLOCKED, whatever the agent graded it (PARTIAL / PASS). A BLOCKED result is never posted on
  // a PR; it needs the env fixed and a re-run. NOT TESTABLE gaps (no test data) stay PARTIAL.
  const blockedScenario = envBlockedScenario(report);
  const envBlocked = Boolean(blockedScenario) && (verdict === 'PARTIAL' || verdict === 'PASS') && scenarioStats(report).fail === 0;
  return {
    exitCode: summary ? Number(summary[1]) : rc,
    // Exit 3 / 4 / 5 = the run could not start (queue timeout, env not ready, a local tree that would
    // not come up or its base hosts down): environment problems, not bugs.
    verdict: envBlocked ? 'BLOCKED' : verdict ?? (rc === 3 || rc === 4 || rc === 5 ? 'BLOCKED' : 'ERROR'),
    ...(envBlocked ? { agentVerdict: verdict } : {}),
    blockedReason: envBlocked
      ? `${scenarioStats(report).blocked} scenario(s) blocked by the environment (graded ${verdict} by the agent): ${blockedScenario}`.slice(0, 600)
      : blockedReason,
    runDir: summary?.[3] ?? null,
    specFiles: specs ? Number(specs[1]) : 0,
    report,
    logPath,
    at: new Date().toISOString(),
  };
}

/** The first BLOCKED scenario line of the report's SCENARIOS list ("- BLOCKED 3. …"), or null. */
function envBlockedScenario(report: unknown): string | null {
  const m = /^\s*[-*]\s*BLOCKED\b\s*(.*)$/m.exec(String(report ?? ''));
  return m ? (m[1] ?? '').trim() || 'BLOCKED' : null;
}

/**
 * Scenario counts from the agent report's SCENARIOS list ("- PASS 1. …",
 * "- NOT TESTABLE 2. …"), plus the first not-testable / blocked reason.
 */
export function scenarioStats(report: unknown): ScenarioStats {
  const KEYS = { PASS: 'pass', FAIL: 'fail', 'NOT TESTABLE': 'notTestable', BLOCKED: 'blocked' } as const;
  const stats: ScenarioStats = { pass: 0, fail: 0, notTestable: 0, blocked: 0, firstGap: null };
  for (const line of String(report ?? '').split('\n')) {
    const m = /^\s*[-*]\s*(PASS|FAIL|NOT TESTABLE|BLOCKED)\b\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = KEYS[m[1] as keyof typeof KEYS];
    stats[key] += 1;
    if ((key === 'notTestable' || key === 'blocked') && !stats.firstGap) stats.firstGap = (m[2] ?? '').trim();
  }
  return stats;
}

/** "7 passed, 2 not testable" */
export function describeStats(st: Omit<ScenarioStats, 'firstGap'>): string {
  const counts: [number, string][] = [[st.pass, 'passed'], [st.fail, 'failed'], [st.notTestable, 'not testable'], [st.blocked, 'blocked']];
  const parts = counts.filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
  return parts.join(', ') || 'no scenario list in the report';
}

export function writeQaResult(identifier: string, result: QaRunResult): void {
  writeFileSync(qaResultPath(identifier), JSON.stringify(result, null, 2));
}
