import { spawn } from 'node:child_process';
import chalk from 'chalk';
import { startTownServer } from '../town.js';

/** The town's flags (--port, --hours, --host, --public-host…) out of `args`: { opts, rest }. */
export function townOptions(args, env = process.env) {
  const rest = [];
  const opts = { port: 4477, hours: 12, host: '127.0.0.1', publicHosts: (env.ISSUE_MINER_TOWN_PUBLIC_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean), open: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i], v = args[i + 1];
    if (a === '--port') { opts.port = Number(v); i += 1; }
    else if (a === '--hours') { opts.hours = Number(v); i += 1; }
    else if (a === '--host') { opts.host = v; i += 1; }
    else if (a === '--public-host') { opts.publicHosts.push(v); i += 1; }
    else if (a === '--open') opts.open = true;
    else rest.push(a);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error('--port must be a port number');
  if (!(opts.hours > 0)) throw new Error('--hours must be a positive number');
  if (!opts.host) throw new Error('--host needs an address, e.g. 0.0.0.0');
  return { opts, rest };
}

/** Start the town server and say where it is. */
export async function startTown(opts) {
  let server;
  try {
    server = await startTownServer({ port: opts.port, host: opts.host, publicHosts: opts.publicHosts, hours: opts.hours });
  } catch (err) {
    if (err.code === 'EADDRINUSE') throw new Error(`port ${opts.port} is in use (another \`issue-miner town\`?): pick one with --port`);
    throw err;
  }
  const url = `http://127.0.0.1:${server.address().port}/`;
  const also = opts.publicHosts.length ? ` (also as ${opts.publicHosts.join(', ')})` : '';
  console.log(`${chalk.bold('Issue Miner Town')} on ${chalk.cyan(url)}${also} — live, with the last ${opts.hours} h to replay.`);
  return server;
}

/**
 * `issue-miner town [--port N] [--hours N] [--host ADDR] [--public-host NAME…] [--open]`: the
 * lifecycle as an office in the browser. --host 0.0.0.0 and --public-host (or
 * ISSUE_MINER_TOWN_PUBLIC_HOSTS) serve it under another name: only behind a proxy that
 * authenticates, since its buttons run issue-miner commands.
 */
export async function cmdTown(args) {
  const { opts } = townOptions(args);
  const server = await startTown(opts);
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(chalk.dim('Ctrl-C to stop.'));
  if (opts.open) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
  await new Promise((done) => {
    const stop = () => server.close(() => done());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
