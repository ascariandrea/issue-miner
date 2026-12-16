#!/usr/bin/env node
import chalk from 'chalk';
import { loadConfig } from '../lib/config.js';
import { cmdReview, cmdQaJob, cmdQaComment, cmdJobs } from '../lib/job-commands.js';
import { cmdHook, cmdOnExit, cmdQaDone, cmdQaProvisioned } from '../lib/commands/callbacks.js';
import { cmdHelp } from '../lib/commands/help.js';
import { cmdInit } from '../lib/commands/init.js';
import { cmdSteer, cmdDismiss, cmdAbort, cmdAdvance, cmdApprove, cmdDebug, cmdDone, cmdPause, cmdPoll, cmdRequeue, cmdReset, cmdResume, cmdRoute, cmdSetPr, cmdSkip, cmdStart, cmdTriage } from '../lib/commands/issue.js';
import { cmdLogs } from '../lib/commands/logs.js';
import { cmdCleanup, cmdLearn, cmdMissed, cmdRebase, cmdReconcile, cmdReleaseCheck, cmdReleaseFix, cmdReleasePoll, cmdSupervise } from '../lib/commands/maintenance.js';
import { cmdCost, cmdFocus, cmdLifecycle, cmdList, cmdStats, cmdStatus, cmdSummary, cmdTui } from '../lib/commands/status.js';
import { cmdWait, cmdWatch } from '../lib/commands/watch.js';
import { cmdPaperclipReattach, cmdPaperclipStage } from '../lib/commands/paperclip.js';
import { cmdUp } from '../lib/commands/up.js';
import { cmdTown } from '../lib/commands/town.js';
import { cmdErrors } from '../lib/commands/errors.js';
import { recordError } from '../lib/errors.js';


const COMMANDS = {
  init: cmdInit,
  poll: cmdPoll,
  watch: cmdWatch,
  list: cmdList,
  start: cmdStart,
  skip: cmdSkip,
  requeue: cmdRequeue,
  reset: cmdReset,
  debug: cmdDebug,
  route: cmdRoute,
  active: cmdStatus,
  done: cmdDone,
  'on-exit': cmdOnExit,
  'paperclip-stage': cmdPaperclipStage,
  'paperclip-reattach': cmdPaperclipReattach,
  town: cmdTown,
  up: cmdUp,
  'qa-done': cmdQaDone,
  'qa-provisioned': cmdQaProvisioned,
  approve: cmdApprove,
  triage: cmdTriage,
  focus: cmdFocus,
  status: cmdStatus,
  logs: cmdLogs,
  summary: cmdSummary,
  lifecycle: cmdLifecycle,
  cost: cmdCost,
  stats: cmdStats,
  advance: cmdAdvance,
  steer: cmdSteer,
  dismiss: cmdDismiss,
  'set-pr': cmdSetPr,
  pause: cmdPause,
  resume: cmdResume,
  abort: cmdAbort,
  review: (args) => cmdReview(args, loadConfig()),
  qa: (args) => cmdQaJob(args, loadConfig()),
  'qa-comment': (args) => cmdQaComment(args, loadConfig()),
  missed: cmdMissed,
  learn: cmdLearn,
  jobs: cmdJobs,
  tui: cmdTui,
  reconcile: cmdReconcile,
  cleanup: cmdCleanup,
  supervise: cmdSupervise,
  hook: cmdHook,
  wait: cmdWait,
  'release-fix': cmdReleaseFix,
  'release-poll': cmdReleasePoll,
  'release-check': cmdReleaseCheck,
  errors: cmdErrors,
  rebase: cmdRebase,
  help: cmdHelp,
};

async function main() {
  const [, , cmd = 'help', ...args] = process.argv;
  // `<cmd> --help` prints help, never runs the command (`watch --help` used to start a watch).
  const handler = args.includes('--help') || args.includes('-h') ? cmdHelp : COMMANDS[cmd] ?? cmdHelp;
  try {
    await handler(args);
  } catch (err) {
    console.error(chalk.red(`[issue-miner] ${err.message}`));
    recordError({ source: 'cli', cmd: [cmd, ...args].join(' ').slice(0, 200), msg: err.message, stack: err.stack });
    process.exitCode = 1;
  }
}

// Anything that escapes main (a timer, a stream): recorded, then the usual crash.
for (const ev of ['uncaughtException', 'unhandledRejection']) {
  process.on(ev, (err) => {
    recordError({ source: 'crash', cmd: process.argv.slice(2).join(' ').slice(0, 200), msg: err?.message ?? String(err), stack: err?.stack });
    console.error(err);
    process.exit(1);
  });
}

main();
