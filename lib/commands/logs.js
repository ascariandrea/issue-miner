import chalk from 'chalk';
import { existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { readEventsSince, eventsEndOffset, recentEvents, eventsSince } from '../events.js';
import { resolve as resolvePath } from 'node:path';
import { latestLog, listLogs, parseLogLine } from '../session-log.js';
import { hyperlink, linkifyPrUrls } from '../links.js';
import { loadLifecycle, getLifecycle } from '../lifecycle.js';
import { syncQaTests, syncRunningQaTests, qaRunIdFromLog, qaRunsDir, formatTestCounts, describeTestChange } from '../qa-tests.js';
import { isJobId, getJob, describeResult as describeJobResult, FINISHED as JOB_FINISHED } from '../jobs.js';
import { jobQaLogPaths } from '../job-commands.js';
import { TEST_COLOR, getFlag, parseSince, prCell, printEvent, sleep } from '../cli/util.js';
import { printStatus } from './status.js';

/**
 * `issue-miner logs` with no ID: the activity feed of every issue and job,
 * read-only. Same output as `watch` (events + a status line per running
 * session) but it never polls Linear, launches or advances anything, so it is
 * safe next to a running watch (e.g. under launchd).
 *
 *   --since 1h | 2d | <date>   replay events from then (default: the last 15)
 *   --id ENG-1,job-review      only these ids (prefix match)
 *   --status-every 30          seconds between status blocks (0 = off)
 */
export async function streamFeed(args) {
  const ids = (getFlag(args, '--id', '') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const inScope = (id) => !ids.length || ids.some((p) => String(id ?? '').toLowerCase().startsWith(p.toLowerCase()));
  const statusEverySec = parseInt(getFlag(args, '--status-every', '30'), 10);
  const since = getFlag(args, '--since', null);

  const replay = (since ? eventsSince(parseSince(since)) : recentEvents({ limit: 500 })).filter((e) => inScope(e.id));
  const lifecycle = loadLifecycle();
  (since ? replay : replay.slice(-15)).forEach((e) => printEvent(e, lifecycle));
  if (statusEverySec > 0) printStatus(inScope);
  console.log(chalk.dim(`(streaming${ids.length ? ` ${ids.join(', ')}` : ''} — read-only, Ctrl+C to stop · one session: \`issue-miner logs <ID> -f\`)`));
  process.on('SIGINT', () => process.exit(0));

  let offset = eventsEndOffset();
  let lastStatus = Date.now();
  let streaming = true;
  while (streaming) {
    await sleep(1000);
    syncRunningQaTests(inScope);
    const res = readEventsSince(offset);
    offset = res.offset;
    const fresh = res.events.filter((e) => inScope(e.id));
    if (fresh.length) {
      const lc = loadLifecycle();
      fresh.forEach((e) => printEvent(e, lc));
    }
    if (statusEverySec > 0 && Date.now() - lastStatus >= statusEverySec * 1000) {
      printStatus(inScope);
      lastStatus = Date.now();
    }
    streaming = !process.stdout.destroyed;
  }
}

/**
 * Pretty-print an issue's agent sessions: what it said, every tool call,
 * errors, and the final result. `-f` follows the live session (and the next
 * stages as they start); `--all` replays every stage; `--qa` shows the QA run.
 */
/**
 * `issue-miner logs <ID> --qa [-f]`: the QA env creation log, the QA run log and the QA agent's
 * own session (its run dir's events.jsonl, shown like a session log), then the tests so far.
 * With -f it keeps following — the env creation, then the run as it starts — until the run ends.
 */
export const QA_FOLLOW_HEARTBEAT_MS = 60_000;

export async function followQaLogs(identifier, { follow, width }) {
  const job = isJobId(identifier);
  const current = () => (job ? getJob(identifier) : getLifecycle(identifier));
  // A finished run keeps only its result (verdict, runDir): fall back to the last run's log.
  const runLog = () => current()?.qa?.logPath ?? lastQaRunLog() ?? null;
  const lastQaRunLog = () => (job ? null : [...recentEvents({ identifier, limit: 300 })].reverse()
    .find((e) => e.type === 'launch' && e.stage === 'qa-running' && e.logPath && existsSync(e.logPath))?.logPath);
  const envLog = () => current()?.qaEnv?.logPath ?? null;
  const paths = () => {
    const raw = job ? jobQaLogPaths(identifier) : [...new Set([envLog(), runLog()])].filter((p) => p && existsSync(p));
    const runId = qaRunIdFromLog(runLog());
    const runDir = current()?.qa?.runDir ?? (runId ? resolvePath(qaRunsDir(), runId) : null);
    const agent = runDir ? resolvePath(runDir, 'events.jsonl') : null;
    return [...raw.map((p) => ({ path: p, kind: 'raw' })), ...(agent && existsSync(agent) ? [{ path: agent, kind: 'agent' }] : [])];
  };
  if (!paths().length && !follow) throw new Error(`No QA log for ${identifier}.`);
  const title = (p) => (p.kind === 'agent' ? 'QA agent session' : p.path === envLog() ? `QA env ${current()?.qaEnv?.ns ?? ''} (create + deploy)` : 'QA run');
  const show = (item) => {
    const line = item.kind === 'tool' ? chalk.cyan(`  ▸ ${item.text}`) : item.kind === 'error' ? chalk.red(`  ✗ ${item.text}`)
      : item.kind === 'done' ? chalk.green.bold(`  ■ ${item.text}`) : item.kind === 'say' ? `  ${item.text}` : chalk.dim(`  ${item.text}`);
    console.log(line);
  };
  const offsets = new Map();
  const partials = new Map();
  let lastOutput = Date.now();
  const drain = () => {
    for (const p of paths()) {
      if (!offsets.has(p.path)) { console.log(`\n${chalk.bold.yellow(`── ${title(p)}`)}${chalk.dim(`  ${p.path}`)}`); offsets.set(p.path, 0); }
      const size = statSync(p.path).size;
      const from = offsets.get(p.path);
      if (size <= from) continue;
      const fd = openSync(p.path, 'r');
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      closeSync(fd);
      offsets.set(p.path, size);
      lastOutput = Date.now();
      const lines = ((partials.get(p.path) ?? '') + buf.toString('utf8')).split('\n');
      partials.set(p.path, lines.pop());
      for (const line of lines) {
        if (p.kind === 'agent') parseLogLine(line, { width }).forEach(show);
        else console.log(line);
      }
    }
  };
  const tests = () => {
    const st = syncQaTests(identifier, runLog());
    if (st && st.runId === qaRunIdFromLog(runLog()) && Object.keys(st.tests).length) {
      console.log(chalk.bold.yellow(`\n── Tests so far (${formatTestCounts(st)})`) + chalk.dim(`  run ${st.runId}`));
      for (const t of Object.values(st.tests)) {
        const color = { passed: chalk.green, failed: chalk.red, flaky: chalk.yellow }[t.history.at(-1)] ?? chalk.white;
        console.log(`  ${color(describeTestChange(t).replace(/^QA /, ''))}`);
      }
    }
  };
  drain();
  if (!follow) { tests(); return; }

  // Following: until the QA run (and the env creation before it) is over.
  const RUNNING = new Set(['RUNNING', 'PROVISIONING']);
  const live = () => {
    const c = current();
    return job ? !['done', 'failed'].includes(c?.state) : ['qa-briefing', 'qa-provisioning', 'qa-running'].includes(c?.state) || RUNNING.has(c?.qa?.verdict);
  };
  if (!live()) {
    const c = current();
    console.log(chalk.bold(`\nQA already over: ${c?.qa?.verdict ?? c?.state ?? 'done'}`) + (c?.qa?.finishedAt ? chalk.dim(` at ${new Date(c.qa.finishedAt).toTimeString().slice(0, 5)}`) : '') + (c?.qa?.reason ? chalk.dim(` — ${c.qa.reason}`) : ''));
    tests();
    return;
  }
  console.log(chalk.dim(`\n(following the QA of ${identifier} until it ends — Ctrl+C to stop)`));
  process.on('SIGINT', () => process.exit(0));
  let feedOffset = eventsEndOffset();
  while (live()) {
    await new Promise((r) => setTimeout(r, 1000));
    drain();
    syncRunningQaTests((id) => id === identifier);
    const res = readEventsSince(feedOffset);
    feedOffset = res.offset;
    for (const e of res.events) {
      if (e.id !== identifier || !(e.type === 'test' || e.stage?.startsWith('qa'))) continue;
      console.log((TEST_COLOR[e.status] ?? chalk.magenta)(`  ${e.type === 'test' ? '' : '· '}${e.msg}`));
      lastOutput = Date.now();
    }
    // Nothing new for a while: say so, so a quiet follow is not mistaken for a dead one.
    if (Date.now() - lastOutput >= QA_FOLLOW_HEARTBEAT_MS) {
      const c = current();
      const since = c?.qa?.startedAt ?? c?.qaEnv?.startedAt;
      const mins = since ? Math.round((Date.now() - Date.parse(since)) / 60_000) : null;
      const quietFor = Math.round((Date.now() - Math.max(...paths().map((p) => statSync(p.path).mtimeMs), 0)) / 60_000);
      console.log(chalk.dim(`  … ${new Date().toTimeString().slice(0, 5)} still ${c?.state ?? c?.qa?.verdict ?? 'running'}${mins !== null ? ` (${mins} min)` : ''} · no new log line for ${quietFor} min`));
      lastOutput = Date.now();
    }
  }
  drain();
  const c = current();
  console.log(chalk.bold(`\nQA over: ${c?.qa?.verdict ?? c?.state ?? 'done'}`) + (c?.qa?.reason ? chalk.dim(` — ${c.qa.reason}`) : ''));
  tests();
}

export async function cmdLogs(args) {
  const valued = new Set(['--since', '--id', '--status-every']);
  const identifier = args.find((a, i) => !a.startsWith('-') && !valued.has(args[i - 1]));
  if (!identifier) return streamFeed(args);
  const follow = args.includes('-f') || args.includes('--follow');
  const width = Math.max(80, (process.stdout.columns || 160) - 4);

  if (args.includes('--qa')) return followQaLogs(identifier, { follow, width });

  const stageOf = new Map(recentEvents({ identifier, limit: 500 })
    .filter((e) => e.type === 'launch' && e.logPath)
    .map((e) => [e.logPath, e.stage]));
  const header = (path) => {
    const stamp = path.match(/-(\d{4}-\d\d-\d\dT\d\d-\d\d)/)?.[1]?.replace('T', ' ').replace(/-(\d\d)$/, ':$1') ?? '';
    const lc = getLifecycle(identifier);
    const pr = prCell(lc);
    console.log(`\n${chalk.bold.yellow('── ')}${hyperlink(chalk.bold.yellow(identifier), lc?.url, { fallback: false })}${pr ? ` ${pr}` : ''}${chalk.bold.yellow(` · ${stageOf.get(path) ?? 'session'} · ${stamp} UTC`)}${chalk.dim(`  ${path}`)}`);
  };
  const show = (item) => {
    switch (item.kind) {
      case 'say': console.log(`  ${linkifyPrUrls(item.text)}`); break;
      case 'tool': console.log(chalk.cyan(`  ▸ ${linkifyPrUrls(item.text)}`)); break;
      case 'error': console.log(chalk.red(`  ✗ ${item.text}`)); break;
      case 'done':
        console.log(chalk.green.bold(`  ■ ${item.text}`));
        if (item.final) console.log(chalk.green(`    ${linkifyPrUrls(item.final)}`));
        break;
      default: console.log(chalk.dim(`  ${item.text}`));
    }
  };

  const logs = listLogs(identifier);
  if (!logs.length) {
    if (!follow) throw new Error(`No session logs for ${identifier} (headless mode only).`);
    console.log(chalk.dim(`Waiting for a ${identifier} session to start…`));
  }
  const replay = args.includes('--all') ? logs : logs.slice(-1);
  let current = null;
  let offset = 0;
  let partial = '';
  const readNew = () => {
    const size = statSync(current).size;
    if (size <= offset) return;
    const fd = openSync(current, 'r');
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    closeSync(fd);
    offset = size;
    const lines = (partial + buf.toString('utf8')).split('\n');
    partial = lines.pop();
    for (const line of lines) parseLogLine(line, { width }).forEach(show);
  };
  for (const path of replay) {
    header(path);
    current = path; offset = 0; partial = '';
    readNew();
  }
  if (!follow) return;

  const job = isJobId(identifier);
  let feedOffset = eventsEndOffset();
  const showTests = () => {
    syncRunningQaTests((id) => id === identifier);
    const res = readEventsSince(feedOffset);
    feedOffset = res.offset;
    for (const e of res.events) {
      if (e.id === identifier && e.type === 'test') console.log((TEST_COLOR[e.status] ?? chalk.white)(`  ${e.msg}`));
    }
  };
  console.log(chalk.dim(`\n(following ${identifier}${job ? ' until the job ends' : ''} — Ctrl+C to stop)`));
  process.on('SIGINT', () => process.exit(0));
  // A job's QA env creation and QA run logs are plain text: tail them after its sessions.
  const rawOffsets = new Map();
  const tailRaw = () => {
    for (const path of jobQaLogPaths(identifier)) {
      if (!rawOffsets.has(path)) {
        console.log(`\n${chalk.bold.yellow('── ')}${chalk.bold.yellow(path === getJob(identifier)?.qaEnv?.logPath ? 'QA env (create + deploy)' : 'QA run')}${chalk.dim(`  ${path}`)}`);
        rawOffsets.set(path, 0);
      }
      const size = statSync(path).size;
      const from = rawOffsets.get(path);
      if (size <= from) continue;
      const fd = openSync(path, 'r');
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      closeSync(fd);
      rawOffsets.set(path, size);
      process.stdout.write(buf.toString('utf8'));
    }
  };
  for (;;) {
    const newest = latestLog(identifier);
    if (newest && newest !== current) {
      if (current) readNew();
      header(newest);
      current = newest; offset = 0; partial = '';
    }
    if (current) readNew();
    showTests();
    if (job) {
      tailRaw();
      const j = getJob(identifier);
      if (!j || JOB_FINISHED.has(j.state)) {
        if (j) console.log(`\n${describeJobResult(j)}`);
        return;
      }
    }
    await sleep(1000);
  }
}
