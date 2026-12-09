import { copyFileSync, existsSync, mkdirSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import chalk from 'chalk';
import { PKG_ROOT, HOME_DIR, HOME_MODE, CONFIG_PATH } from '../config.js';

const WHERE = {
  env: 'ISSUE_MINER_HOME',
  checkout: 'this checkout (run from a git clone)',
  installed: 'the default for an installed package',
};

export const PLIST_LABEL = 'dev.issue-miner.watch';

/** launchd.plist.template with this install's paths filled in. */
export function renderPlist({ pkgRoot = PKG_ROOT, home = HOME_DIR, path = process.env.PATH ?? '' } = {}) {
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
      console.log(chalk.dim(`  start it: launchctl load ${plist} (run either this or \`watch\`, not both)`));
    }
  }
  console.log(`
Next:
  ${hasKey ? '·  LINEAR_API_KEY: already set' : `·  ${resolve(HOME_DIR, '.env')}: set LINEAR_API_KEY`}
  ·  ${CONFIG_PATH}: set workspaceRoot (the folder holding your repos), teamKey, labelMap
  ·  issue-miner debug      check routing and workflow states against Linear (read-only)
  ·  issue-miner watch      or: issue-miner tui`);
}
