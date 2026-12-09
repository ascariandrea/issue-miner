import chalk from 'chalk';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../config.js';
import { listActive, isPaused } from '../active.js';
import { loadQueue, saveQueue } from '../queue.js';
import { focusSession } from '../spawner.js';
import { recentEvents, eventsSince } from '../events.js';
import { usageGate } from '../usage.js';
import { issueCost, costByStage, formatCost, logCost, qaAgentLog } from '../costs.js';
import { computeStats, formatStats } from '../stats.js';
import { STATE_DIR } from '../config.js';
import { resolve as resolvePath } from 'node:path';
import { summarizeLog, formatDuration } from '../session-log.js';
import { hyperlink } from '../links.js';
import { loadLifecycle, getLifecycle } from '../lifecycle.js';
import { explainQueue, describeWhy } from '../scheduler.js';
import { listJobs, isStale, getJob, reapStaleJobs, FINISHED as JOB_FINISHED } from '../jobs.js';
import { blockerCheck } from '../cli/flow.js';
import { clock, getFlag, issueCell, lastLine, parseSince, pidAlive, prCell, printEvent, testsCell, usageCell } from '../cli/util.js';
import { printSessionSummary } from './watch.js';

/** Summary of a window: since the last `watch` start by default, or `--since 3h|2d|<date>`. */
export async function cmdSummary(args) {
  const since = getFlag(args, '--since', null);
  let from;
  if (since) from = parseSince(since);
  else {
    try { from = JSON.parse(readFileSync(resolvePath(STATE_DIR, 'last-watch.json'), 'utf8')).startedAt; }
    catch { from = parseSince('24h'); }
  }
  printSessionSummary(from);
}

/** One line per running agent session and QA run: stage, elapsed, activity, last action. */
export function statusLines(inScope = () => true) {
  const lifecycle = loadLifecycle();
  const width = Math.max(60, (process.stdout.columns || 160) - 70);
  const lines = listActive().filter((s) => inScope(s.identifier)).map((s) => {
    const lc = lifecycle[s.identifier] ?? {};
    const elapsed = formatDuration(Math.max(0, Math.round((Date.now() - new Date(s.spawnedAt).getTime()) / 1000)));
    const sum = summarizeLog(s.logPath);
    const parts = [
      issueCell(s.identifier, lc),
      chalk.yellow((s.stage ?? lc.state ?? '?').padEnd(12)),
      chalk.dim(elapsed.padStart(7)),
    ];
    if (lc.prUrl) parts.push(prCell(lc));
    if (pidAlive(s.pid) === false) parts.push(chalk.red('⚠ process gone'));
    if (sum) {
      parts.push(chalk.dim(`${String(sum.tools).padStart(3)} tools${sum.errors ? chalk.red(` ${sum.errors}✗`) : ''} · idle ${formatDuration(sum.idleSec)}`));
      parts.push(sum.lastAction.slice(0, width));
    } else if (s.terminalApp && s.terminalApp !== 'headless') {
      parts.push(chalk.dim(`in a ${s.terminalApp} tab — \`issue-miner focus ${s.identifier}\``));
    }
    return `  ${parts.join('  ')}`;
  });
  for (const [id, lc] of Object.entries(lifecycle)) {
    if (!inScope(id)) continue;
    if (lc.state !== 'qa-running' && lc.state !== 'qa-provisioning') continue;
    const since = lc.qa?.startedAt ? formatDuration(Math.round((Date.now() - new Date(lc.qa.startedAt).getTime()) / 1000)) : '?';
    const tail = lastLine(lc.qa?.logPath);
    lines.push(`  ${issueCell(id, lc)} ${chalk.yellow(lc.state.padEnd(12))}  ${chalk.dim(since.padStart(7))}  ${prCell(lc)}  ${chalk.dim(lc.state === 'qa-running' ? 'E2E QA' : `creating ${lc.qaEnv?.ns ?? 'QA env'}`)}  ${lc.state === 'qa-running' ? testsCell(id, lc.qa?.logPath) : ''}${(tail ?? '').slice(0, width)}`);
  }
  // One-off PR jobs: not in the lifecycle nor the active slots.
  for (const job of listJobs()) {
    if (JOB_FINISHED.has(job.state) || !inScope(job.id)) continue;
    const startedAt = job.phase === 'qa-running' ? job.qa?.startedAt : job.createdAt;
    const elapsed = formatDuration(Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000)));
    const parts = [issueCell(job.id, { url: job.pr.url }, 20), chalk.yellow(job.phase.padEnd(12)), chalk.dim(elapsed.padStart(7))];
    if (isStale(job)) parts.push(chalk.red('⚠ process gone'));
    if (job.phase === 'qa-running') {
      parts.push(chalk.dim('E2E QA'), `${testsCell(job.id, job.qa?.logPath)}${(lastLine(job.qa?.logPath) ?? '').slice(0, width)}`);
    } else {
      const sum = summarizeLog(job.logPath);
      if (sum) parts.push(chalk.dim(`${String(sum.tools).padStart(3)} tools · idle ${formatDuration(sum.idleSec)}`), sum.lastAction.slice(0, width));
    }
    lines.push(`  ${parts.join('  ')}`);
  }
  return lines;
}

export function printStatus(inScope) {
  const lines = statusLines(inScope);
  if (!lines.length) return;
  const usage = usageCell();
  console.log(chalk.dim(`── running · ${clock(new Date().toISOString())} ${usage ? '· ' : ''}`) + usage + chalk.dim(' ──'));
  lines.forEach((l) => console.log(l));
}

/** What is happening right now: running sessions, issues in flight, recent activity. */
export async function cmdStatus() {
  await reapStaleJobs();
  const usage = usageCell({ withAge: true });
  if (usage) {
    const gate = usageGate(loadConfig().usageGate);
    console.log(`${chalk.bold('Claude usage')}  ${usage}`);
    if (gate) console.log(chalk.yellow(`  ⏸ new sessions on hold: ${gate.reason} (usageGate)`));
    console.log('');
  }
  const running = statusLines();
  console.log(chalk.bold(`Running (${running.length})`));
  if (running.length) running.forEach((l) => console.log(l));
  else console.log(chalk.dim('  nothing running'));

  const inFlight = Object.entries(loadLifecycle()).filter(([, v]) => !['merged', 'closed', 'aborted'].includes(v.state));
  if (inFlight.length) {
    console.log(chalk.bold(`\nIn flight (${inFlight.length})`));
    for (const [id, v] of inFlight) {
      const bits = [
        issueCell(id, v),
        chalk.yellow(v.state.padEnd(17)),
        isPaused(id) ? chalk.magenta('⏸ paused') : null,
        v.prUrl ? prCell(v) : null,
        v.qa?.verdict ? chalk.dim(`qa:${v.qa.verdict}`) : null,
        formatCost(issueCost(id)) ? chalk.cyan(formatCost(issueCost(id))) : null,
        v.attention ? chalk.red(`⚠ ${v.attention}`) : chalk.dim(v.title ?? ''),
      ].filter(Boolean);
      console.log(`  ${bits.join('  ')}`);
    }
  }

  const queue = loadQueue();
  if (queue.items.length) console.log(chalk.dim(`\nQueued: ${queue.items.map((i) => i.identifier).join(', ')}`));

  const recent = recentEvents({ limit: 12 });
  if (recent.length) {
    console.log(chalk.bold('\nRecent activity'));
    { const lifecycle = loadLifecycle(); recent.forEach((e) => printEvent(e, lifecycle)); }
  }
}

export async function cmdList() {
  const queue = loadQueue();
  if (!queue.items.length) {
    console.log(chalk.dim('Queue is empty.'));
    return;
  }
  // Same decision as watch's next poll, with each blocker's state fetched from Linear now.
  const cfg = loadConfig();
  const blockerCleared = await blockerCheck(queue.items, cfg);
  saveQueue(queue); // keeps the blocker states for the TUI
  const why = explainQueue(queue.items, {
    maxConcurrent: cfg.maxConcurrent,
    parallelPerProject: cfg.worktrees.enabled,
    blockerCleared,
    usageHold: usageGate(cfg.usageGate)?.reason ?? null,
    stacking: { enabled: cfg.stacking.enabled, qaEnabled: cfg.qa.enabled },
  });
  const color = { next: chalk.green, blocked: chalk.red, 'waiting-slot': chalk.dim };
  const counts = why.reduce((m, e) => ({ ...m, [e.status]: (m[e.status] ?? 0) + 1 }), {});
  console.log(chalk.bold(`Queue (${queue.items.length}), in launch order:`) + chalk.dim(`  ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(' · ')}`));
  for (const e of why) {
    const c = color[e.status] ?? chalk.yellow;
    console.log(`  ${chalk.dim(`#${e.order}`.padEnd(4))} ${chalk.green(e.item.identifier.padEnd(10))} ${chalk.yellow((e.item.projectRel ?? '').padEnd(14))} ${c(describeWhy(e))}`);
    console.log(chalk.dim(`       ${e.item.title}`));
  }
}

export async function cmdLifecycle(args) {
  const data = loadLifecycle();
  const entries = Object.entries(data);
  if (!entries.length) {
    console.log(chalk.dim('No lifecycle entries.'));
    return;
  }
  const filter = args[0];
  const filtered = filter ? entries.filter(([, v]) => v.state === filter) : entries;
  console.log(chalk.bold(`Lifecycle (${filtered.length}${filter ? `/${entries.length}` : ''}):`));
  for (const [id, v] of filtered) {
    const pr = v.prUrl ? `  ${prCell(v)}` : '';
    const rounds = v.fixRound ? chalk.dim(`  fix#${v.fixRound}`) : '';
    const qa = v.qa?.verdict ? chalk.dim(`  qa:${v.qa.verdict}`) : '';
    const flag = v.attention ? chalk.red('  ⚠') : '';
    const cost = formatCost(issueCost(id));
    console.log(`  ${chalk.green(hyperlink(id, v.url, { fallback: false }))}${" ".repeat(Math.max(1, 10 - id.length))}${chalk.yellow(v.state.padEnd(17))} ${chalk.cyan(cost.padStart(8))}  ${v.projectRel ?? ''}${rounds}${qa}${pr}${flag}  ${v.title ?? ''}`);
  }
}

/**
 * `issue-miner cost [ID…]`: what issues cost (the sessions' `total_cost_usd`).
 *   no ID — every tracked issue and job, most expensive first, and the total
 *   ID    — per stage, and per session with --sessions
 */
/**
 * `issue-miner stats [--since 7d|<date>] [--repo <dir>] [--json]`: sessions, cost and time per
 * stage, and reviews per coded issue — the baseline in docs/architecture-review.md.
 */
export async function cmdStats(args) {
  const since = getFlag(args, '--since', null);
  const s = computeStats({
    events: eventsSince(since ? parseSince(since) : ''),
    lifecycle: loadLifecycle(),
    since: since ? parseSince(since) : null,
    repo: getFlag(args, '--repo', null),
    costOf: (e) => logCost(e.stage === 'qa-running' ? qaAgentLog(e.logPath) : e.logPath),
  });
  if (args.includes('--json')) { console.log(JSON.stringify(s, null, 2)); return; }
  console.log(formatStats(s));
}

export async function cmdCost(args) {
  const ids = args.filter((a) => !a.startsWith('-'));
  const note = chalk.dim('Claude Code\'s total_cost_usd per session: the API price of the tokens used (an estimate on a subscription plan). `+` = sessions still running or killed before reporting.');
  if (ids.length) {
    for (const id of ids) {
      const c = issueCost(id);
      const lc = getLifecycle(id) ?? getJob(id);
      console.log(`${chalk.bold(id)}  ${chalk.cyan(formatCost(c) || '$0.00')}  ${chalk.dim(`${c.sessions.length} session(s)${lc?.title ? ` · ${lc.title}` : ''}`)}`);
      for (const st of costByStage(c)) {
        console.log(`  ${st.stage.padEnd(16)} ${`$${st.cost.toFixed(2)}`.padStart(8)}${st.pending ? '+' : ' '} ${chalk.dim(`${st.sessions} session(s)`)}`);
      }
      if (args.includes('--sessions')) {
        console.log(chalk.dim('  sessions:'));
        for (const s of c.sessions) {
          console.log(chalk.dim(`    ${s.at.slice(0, 16).replace('T', ' ')}  ${(s.stage ?? '?').padEnd(16)} ${(s.cost == null ? '—' : `$${s.cost.toFixed(2)}`).padStart(8)}  ${s.logPath}`));
        }
      }
      console.log('');
    }
    console.log(note);
    return;
  }
  const rows = [
    ...Object.entries(loadLifecycle()).map(([id, v]) => ({ id, state: v.state, title: v.title, c: issueCost(id) })),
    ...listJobs().map((j) => ({ id: j.id, state: j.state, title: `${j.kind} ${j.pr?.repo}#${j.pr?.number}`, c: issueCost(j.id) })),
  ].filter((r) => r.c.sessions.length).sort((a, b) => b.c.total - a.c.total);
  if (!rows.length) { console.log(chalk.dim('No sessions yet.')); return; }
  for (const r of rows) {
    console.log(`  ${chalk.cyan(formatCost(r.c).padStart(9))}  ${chalk.green(r.id.padEnd(12))} ${chalk.yellow(r.state.padEnd(17))} ${chalk.dim(r.title ?? '')}`);
  }
  const total = rows.reduce((sum, r) => sum + r.c.total, 0);
  console.log(chalk.bold(`\n  $${total.toFixed(2)} in total`) + chalk.dim(` · ${rows.length} issue(s)/job(s) · \`issue-miner cost <ID> [--sessions]\` for a breakdown`));
  console.log(note);
}

export async function cmdFocus(args) {
  const identifier = args[0];
  if (!identifier) throw new Error('Usage: issue-miner focus <ID>');
  const sessions = listActive();
  const session = sessions.find((s) => s.identifier === identifier);
  if (!session) throw new Error(`No active session for ${identifier}.`);
  const res = focusSession({
    sessionId: session.sessionId,
    windowId: session.windowId,
    terminalApp: session.terminalApp,
  });
  if (res.ok) {
    console.log(chalk.dim(`Focused ${identifier} (tab#${session.tabIndex ?? '?'})`));
  } else {
    console.log(chalk.yellow(`Could not focus ${identifier}: ${res.reason}`));
  }
}

/** `issue-miner tui`: the Ink TUI (bin/issue-miner-tui.mjs) in this terminal. */
export async function cmdTui() {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const tui = fileURLToPath(new URL('../../bin/issue-miner-tui.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [tui], { stdio: 'inherit' });
  process.exitCode = res.status ?? 1;
}
