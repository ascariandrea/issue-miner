import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { logEvent } from './events.js';
import { writeReview } from './reviews.js';

/**
 * Deterministic checks before any LLM review (`checks` in config): after a coding or fixing
 * session exits clean, issue-miner itself runs the repo's lint / typecheck / unit-test
 * commands in the worktree. A failure goes straight back to a fixing session with the output
 * (no review session runs on a red tree); a pass is handed to the reviewer, which then does not
 * run them again.
 *
 *   checks: { enabled, timeoutSec, commands: { "<repo dir>": ["pnpm lint", ...], "*": [...] } }
 */

const TAIL_LINES = 80;

/** The commands for a repo (its checkout dir name), else the "*" ones, else []. */
export function checkCommands(cfg, repoTop) {
  const c = cfg?.checks;
  if (!c?.enabled || !repoTop) return [];
  const list = c.commands?.[basename(repoTop)] ?? c.commands?.['*'] ?? [];
  return Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s.trim()) : [];
}

/** The install command for a lockfile in `dir`, or null. Frozen: a check never rewrites it. */
export function detectInstall(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile --prefer-offline';
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn install --frozen-lockfile';
  if (existsSync(join(dir, 'package-lock.json'))) return 'npm ci --prefer-offline --no-audit';
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun install --frozen-lockfile';
  return null;
}

/**
 * The command that installs the worktree's dependencies before the checks, or null.
 * The coding agent installs what it needs (often one package); the checks may span the whole
 * workspace (e.g. a filter that pulls the root package in), so issue-miner installs it all.
 */
export function installCommand(cfg, repoTop, dir) {
  let v = cfg?.checks?.install ?? 'auto';
  if (v && typeof v === 'object') v = v[basename(repoTop ?? '')] ?? v['*'] ?? 'auto';
  if (v === false || v === null || v === '') return null;
  return v === 'auto' || v === true ? detectInstall(dir) : String(v);
}

function tail(text, n = TAIL_LINES) {
  const lines = String(text ?? '').replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

/**
 * Run the commands in order in `dir`, stopping at the first failure.
 * → { ok, head, at, results: [{ cmd, rc, ms, timedOut, tail }] }
 */
export function runChecks(dir, commands, { timeoutSec = 900, run = spawnSync } = {}) {
  const head = run('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null;
  const results = [];
  for (const cmd of commands) {
    const t0 = Date.now();
    const r = run('bash', ['-lc', cmd], { cwd: dir, encoding: 'utf8', timeout: timeoutSec * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: '1' } });
    const timedOut = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM';
    const rc = r.status ?? (timedOut ? 124 : 1);
    results.push({ cmd, rc, ms: Date.now() - t0, timedOut, tail: rc === 0 ? '' : tail(`${r.stdout ?? ''}\n${r.stderr ?? ''}${r.error && !timedOut ? `\n${r.error.message}` : ''}`) });
    if (rc !== 0) break;
  }
  return { ok: results.every((r) => r.rc === 0), head, at: new Date().toISOString(), results };
}

/** Review-file findings for a failed run, so the fixing session reads them like review findings. */
export function checkFindings(res) {
  return res.results.filter((r) => r.rc !== 0).map((r) => ({
    severity: 'blocking',
    needsHuman: false,
    file: null,
    line: null,
    problem: `\`${r.cmd}\` ${r.timedOut ? 'timed out' : `failed (exit ${r.rc})`} — issue-miner runs it before any review`,
    suggestion: `Fix the cause (not the check), then run \`${r.cmd}\` yourself until it passes. Last output:\n${r.tail}`,
  }));
}

/** "`pnpm lint` ✓ 12s, `pnpm test` ✗ (exit 1)" */
export function describeChecks(res) {
  return res.results.map((r) => `\`${r.cmd}\` ${r.rc === 0 ? `✓ ${Math.round(r.ms / 1000)}s` : r.timedOut ? '✗ timed out' : `✗ (exit ${r.rc})`}`).join(', ');
}

/** Reviewer prompt lines: the checks already passed on this commit, do not run them again. */
export function checksPassedLines(lastChecks, head) {
  if (!lastChecks?.ok || !lastChecks.results?.length || (head && lastChecks.head && lastChecks.head !== head)) return [];
  return [
    `issue-miner already ran these checks on ${lastChecks.head ? lastChecks.head.slice(0, 12) : 'this commit'} and they all passed: ${lastChecks.results.map((r) => `\`${r.cmd}\``).join(', ')}. Do not run them again — spend the review on reading the code.`,
  ];
}

/**
 * The repo's checks (lib/checks.js) after a coding / fixing session: 'fixing' when they fail
 * and a fix round is left (their output written as the review findings), else null (review
 * next). Records the run in patch.lastChecks.
 */
export function gateChecks(identifier, lc, cfg, round, patch) {
  const commands = checkCommands(cfg, lc.repoTop);
  const dir = [lc.worktreePath, lc.workdirAbs, lc.projectAbs].find((d) => d && existsSync(d));
  if (!commands.length || !dir) return null;
  const install = installCommand(cfg, lc.repoTop, dir);
  const all = install ? [install, ...commands] : commands;
  logEvent(identifier, 'info', `checks: running ${all.map((c) => `\`${c}\``).join(', ')}`);
  const res = runChecks(dir, all, { timeoutSec: cfg.checks.timeoutSec });
  patch.lastChecks = { ok: res.ok, head: res.head, at: res.at, results: res.results.map(({ tail, ...r }) => r) };
  if (res.ok) {
    logEvent(identifier, 'info', `checks passed: ${describeChecks(res)}`);
    return null;
  }
  if (round >= cfg.maxFixRounds) {
    logEvent(identifier, 'info', `checks failed: ${describeChecks(res)} — fix rounds used up (${round}/${cfg.maxFixRounds}), reviewing anyway`);
    return null;
  }
  writeReview(identifier, {
    identifier,
    round,
    hasIssues: true,
    severity: 'blocking',
    summary: `checks failed: ${describeChecks(res)}`,
    issues: checkFindings(res),
  });
  logEvent(identifier, 'info', `checks failed: ${describeChecks(res)} → fixing (round ${round + 1}), no review on a red tree`);
  return 'fixing';
}
