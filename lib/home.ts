import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/**
 * Where issue-miner keeps your config.json, .env and state/:
 *   ISSUE_MINER_HOME            when set
 *   the checkout itself         when run from a git clone (the layout the README's clone setup uses)
 *   ~/.issue-miner              when installed as a package (npm i -g): the package folder is
 *                               replaced on every upgrade, so nothing of yours can live there.
 */
export function resolveHome({ env = process.env, pkgRoot, home = homedir(), exists = existsSync } = {}) {
  if (env.ISSUE_MINER_HOME) return { dir: resolve(expandTilde(env.ISSUE_MINER_HOME, home)), mode: 'env' };
  if (exists(resolve(pkgRoot, '.git'))) return { dir: pkgRoot, mode: 'checkout' };
  return { dir: resolve(home, '.issue-miner'), mode: 'installed' };
}

function expandTilde(p, home) {
  return p === '~' ? home : p.startsWith('~/') ? resolve(home, p.slice(2)) : p;
}
