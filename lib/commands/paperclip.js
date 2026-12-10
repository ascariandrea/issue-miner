// `issue-miner paperclip-stage <ID> --run <token>`: the detached half of a Paperclip-backed
// stage (see lib/paperclip.js and the spawner). Starts the task, waits for it, syncs back,
// and exits with the stage's exit code; the spawner's wrapper then runs `on-exit`.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR, loadConfig } from '../config.js';
import { startPaperclipStage, waitPaperclipStage } from '../paperclip.js';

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
    const rec = await startPaperclipStage({ cfg, ...launch, identifier, run });
    log(`started ${launch.stage} as task ${rec.taskRef} (${cfg.paperclip.url}/issues/${rec.taskRef}), branch ${rec.branch}, ${rec.docs.length} document(s)`);
    rc = await waitPaperclipStage({ cfg, identifier, run, log });
  } catch (err) {
    log(`failed: ${err.message}`);
    rc = 1;
  }
  log(`exit ${rc}`);
  process.exitCode = rc;
}
