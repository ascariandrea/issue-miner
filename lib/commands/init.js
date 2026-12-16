import { copyFileSync, existsSync, mkdirSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import chalk from 'chalk';
import { PKG_ROOT, HOME_DIR, HOME_MODE, CONFIG_PATH } from '../config.js';

const WHERE = {
  env: 'ISSUE_MINER_HOME',
  checkout: 'this checkout (run from a git clone)',
  installed: 'the default for an installed package',
};

export const PLIST_LABEL = 'dev.issue-miner';
/** The label the job had when it ran `watch` alone. */
const OLD_PLIST_LABEL = 'dev.issue-miner.watch';

/**
 * The PATH for the background job: the folder of the node running now first (the job starts
 * `/usr/bin/env node`), then this shell's PATH without the entries that do not outlive it —
 * per-shell folders of version managers (fnm_multishells, nvm's current session) and
 * session-only folders — nor duplicates.
 */
export function jobPath(path = process.env.PATH ?? '', nodeBin = dirname(process.execPath)) {
  const shortLived = /fnm_multishells|\/\.claude\/|\/var\/folders\/|\/private\/tmp\/|^\/tmp\//;
  const seen = new Set();
  return [nodeBin, ...path.split(delimiter)]
    .filter((p) => p && !shortLived.test(p) && !seen.has(p) && seen.add(p))
    .join(delimiter);
}

/** launchd.plist.template with this install's paths filled in. */
export function renderPlist({ pkgRoot = PKG_ROOT, home = HOME_DIR, path = jobPath() } = {}) {
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return readFileSync(resolve(PKG_ROOT, 'launchd.plist.template'), 'utf8')
    .replaceAll('{{ISSUE_MINER_HOME}}', esc(home))
    .replaceAll('{{ISSUE_MINER}}', esc(pkgRoot))
    .replaceAll('{{PATH}}', esc(path));
}

/**
 * `issue-miner init [--launchd]`: create the home folder (config.json, .env, state/) from the
 * examples, never overwriting a file that is already there. --launchd also writes the macOS
 * background job (not loaded: that is yours to do).
 */
export async function cmdInit(args = []) {
  mkdirSync(resolve(HOME_DIR, 'state'), { recursive: true });
  const made = [];
  const kept = [];
  const copy = (example, target, mode = null) => {
    if (existsSync(target)) { kept.push(target); return; }
    copyFileSync(resolve(PKG_ROOT, example), target);
    if (mode) chmodSync(target, mode);
    made.push(target);
  };
  copy('config.example.json', CONFIG_PATH);
  // A key already loaded (e.g. from <workspaceRoot>/.env) needs no second .env.
  const hasKey = Boolean(process.env.LINEAR_API_KEY);
  if (!hasKey) copy('.env.example', resolve(HOME_DIR, '.env'), 0o600);

  console.log(`${chalk.bold('issue-miner home:')} ${HOME_DIR} ${chalk.dim(`(${WHERE[HOME_MODE]})`)}`);
  for (const f of made) console.log(chalk.green(`  created ${f}`));
  for (const f of kept) console.log(chalk.dim(`  kept    ${f} (already there)`));
  if (args.includes('--launchd')) {
    const plist = resolve(homedir(), 'Library', 'LaunchAgents', `${PLIST_LABEL}.plist`);
    if (existsSync(plist) && !args.includes('--force')) {
      console.log(chalk.dim(`  kept    ${plist} (already there; --force rewrites it — unload it first)`));
    } else {
      mkdirSync(resolve(plist, '..'), { recursive: true });
      writeFileSync(plist, renderPlist());
      console.log(chalk.green(`  wrote   ${plist}`));
      console.log(chalk.dim(`  start it: launchctl load ${plist} — it runs \`issue-miner up\` (the town and watch) at login and restarts it if it stops; do not also run watch, town or up by hand`));
      const old = resolve(homedir(), 'Library', 'LaunchAgents', `${OLD_PLIST_LABEL}.plist`);
      if (existsSync(old)) console.log(chalk.yellow(`  ${old} (the older job, watch only) is still there: launchctl unload it and remove it, or both would run`));
    }
  }
  console.log(`
Next:
  ${hasKey ? '·  LINEAR_API_KEY: already set' : `·  ${resolve(HOME_DIR, '.env')}: set LINEAR_API_KEY`}
  ·  ${CONFIG_PATH}: set workspaceRoot (the folder holding your repos), teamKey, labelMap
  ·  issue-miner debug      check routing and workflow states against Linear (read-only)
  ·  issue-miner watch      or: issue-miner tui`);
}
