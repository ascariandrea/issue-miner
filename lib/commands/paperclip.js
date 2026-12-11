// `issue-miner paperclip-stage <ID> --run <token>`: the detached half of a Paperclip-backed
// stage (see lib/paperclip.js and the spawner). Starts the task, waits for it, syncs back,
// and exits with the stage's exit code; the spawner's wrapper then runs `on-exit`.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { STATE_DIR, loadConfig } from '../config.js';
import { getLifecycle, upsertLifecycle } from '../lifecycle.js';
import { readIssueTask, runFile, saveIssueTask, setRunAttention, startPaperclipStage, waitPaperclipStage } from '../paperclip.js';
import { spawnDetached } from '../spawner.js';
import { AGENT_BIN } from '../qa.js';

export const launchFile = (identifier, run) => resolve(STATE_DIR, 'paperclip', `${identifier}-${run}.launch.json`);

const log = (msg) => console.log(`[paperclip ${new Date().toISOString()}] ${msg}`);

export async function cmdPaperclipStage(args) {
  const identifier = args[0];
  const runIdx = args.indexOf('--run');
  const run = runIdx !== -1 ? args[runIdx + 1] : null;
  if (!identifier || !run) throw new Error('Usage: issue-miner paperclip-stage <ID> --run <token>');
  const cfg = loadConfig();
  const launch = JSON.parse(readFileSync(launchFile(identifier, run), 'utf8'));
  let rc;
  try {
    // --resume: the round already started (paperclip-reattach): only wait for it.
    if (args.includes('--resume')) log(`waiting again on run ${run} (reattached)`);
    else {
      const rec = await startPaperclipStage({ cfg, ...launch, identifier, run });
      if (rec.reattachedFrom) log(`${launch.stage}: run ${rec.reattachedFrom} still runs as task ${rec.taskRef} (${rec.reattachedStatus}) — waiting on it again instead of starting a new round (${cfg.paperclip.url}/issues/${rec.taskRef})`);
      else {
        if (rec.replaced) log(`task ${rec.replaced.taskRef} was ${rec.replaced.why}: the issue continues on a new task`);
        if (rec.reopenedFrom) log(`task ${rec.taskRef} was ${rec.reopenedFrom}: reopened for this round`);
        log(`started ${launch.stage} as task ${rec.taskRef} (${cfg.paperclip.url}/issues/${rec.taskRef}), branch ${rec.branch}, ${rec.docs.length} document(s)`);
      }
    }
    rc = await waitPaperclipStage({ cfg, identifier, run, log });
  } catch (err) {
    log(`failed: ${err.message}`);
    // A failure with its own explanation (e.g. a diverged branch) becomes the attention line.
    if (err.attention) setRunAttention(identifier, run, err.attention);
    rc = 1;
  }
  log(`exit ${rc}`);
  process.exitCode = rc;
}

/**
 * `issue-miner paperclip-reattach <ID> [--max-rounds N]`: give a running Paperclip stage a new
 * waiter (this checkout's code, the new limit) without touching its task. The old wrapper is
 * killed before its `paperclip-stage` child, so no on-exit runs; the new wrapper waits on the
 * same run (--resume) and runs on-exit as usual. --max-rounds sets the issue's review-round limit.
 */
export async function cmdPaperclipReattach(args) {
  const identifier = args[0];
  const mi = args.indexOf('--max-rounds');
  const maxRounds = mi !== -1 ? Number(args[mi + 1]) : null;
  if (!identifier || (mi !== -1 && !(maxRounds >= 1))) throw new Error('Usage: issue-miner paperclip-reattach <ID> [--max-rounds N]');
  const session = getLifecycle(identifier)?.session;
  const run = session?.run;
  if (!run || !existsSync(runFile(identifier, run))) throw new Error(`${identifier}: no running Paperclip stage (no run record for its session)`);
  if (maxRounds) {
    const t = readIssueTask(identifier);
    if (!t) throw new Error(`${identifier}: no Paperclip loop task`);
    saveIssueTask(identifier, { ...t, maxRounds });
    log(`${identifier}: review rounds up to ${maxRounds}`);
  }
  const signal = (pid, sig) => { try { process.kill(pid, sig); return true; } catch { return false; } };
  const old = spawnSync('pgrep', ['-f', `paperclip-stage ${identifier} --run ${run}`], { encoding: 'utf8' }).stdout.split(/\s+/).filter(Boolean).map(Number).filter((p) => p !== process.pid);
  // A stage whose waiter already ended (on-exit ran) is not reattached: `start` retries it.
  if (!old.length && !args.includes('--force')) throw new Error(`${identifier}: run ${run} has no live waiter (it ended); \`issue-miner start ${identifier}\` retries the stage`);
  const logPath = session.logPath;
  const script = [
    'log="$1"; agent_bin="$2"; id="$3"; run="$4"',
    'node "$agent_bin" paperclip-stage "$id" --run "$run" --resume >>"$log" 2>&1',
    'rc=$?',
    'node "$agent_bin" on-exit "$id" --rc "$rc" --run "$run" >>"$log" 2>&1',
    'exit "$rc"',
  ].join('\n');
  const cwd = JSON.parse(readFileSync(runFile(identifier, run), 'utf8')).cwd;
  // New waiter first and recorded, then the old one goes (the wrapper first: its on-exit never
  // runs): the supervisor never sees the session's pid dead.
  const pid = spawnDetached(script, [logPath, AGENT_BIN, identifier, run], { cwd });
  upsertLifecycle(identifier, { session: { ...session, pid } });
  if (session.pid) signal(session.pid, 'SIGKILL');
  for (const p of old) signal(p, 'SIGTERM');
  log(`${identifier}: run ${run} reattached (old waiter ${[session.pid, ...old].filter(Boolean).join(', ')} stopped, new ${pid})`);
}
