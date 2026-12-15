import chalk from 'chalk';
import { startTown, townOptions } from './town.js';
import { cmdWatch } from './watch.js';

/**
 * `issue-miner up [town flags] [watch flags]`: the town and the watch loop in one process, the
 * way to run issue-miner as a service (a container, a launchd / systemd unit). The town flags
 * (--port, --hours, --host, --public-host) go to the town, everything else to `watch`.
 */
export async function cmdUp(args) {
  const { opts, rest } = townOptions(args);
  const server = await startTown(opts);
  console.log(chalk.dim('Ctrl-C stops both (agent sessions keep running).\n'));
  try {
    await cmdWatch(rest);
  } finally {
    server.close();
  }
}
