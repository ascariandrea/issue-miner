import { spawn } from 'node:child_process';
import chalk from 'chalk';
import { startTownServer } from '../town.js';

/** `issue-miner town [--port N] [--hours N] [--open]`: the lifecycle as an office in the browser. */
export async function cmdTown(args) {
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def; };
  const port = opt('--port', 4477);
  const hours = opt('--hours', 12);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be a port number');
  if (!(hours > 0)) throw new Error('--hours must be a positive number');
  let server;
  try {
    server = await startTownServer({ port, hours });
  } catch (err) {
    if (err.code === 'EADDRINUSE') throw new Error(`port ${port} is in use (another \`issue-miner town\`?): pick one with --port`);
    throw err;
  }
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`${chalk.bold('Issue Miner Town')} on ${chalk.cyan(url)} — live, with the last ${hours} h to replay. Ctrl-C to stop.`);
  if (args.includes('--open')) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
  await new Promise((done) => {
    const stop = () => server.close(() => done());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
