// Where config.json, .env and state/ live: the checkout, ~/.issue-miner once installed, or
// ISSUE_MINER_HOME. `init` creates them there and never overwrites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveHome } from '../dist/lib/home.js';
import { BIN, PKG } from './helpers/e2e.mjs';
import { isolatedEnv } from './helpers/isolated-env.mjs';

test('home: ISSUE_MINER_HOME, else the checkout, else ~/.issue-miner', () => {
  const pkgRoot = '/opt/pkg';
  const home = '/Users/me';
  const git = (p) => p === '/opt/pkg/.git';
  assert.deepEqual(resolveHome({ env: { ISSUE_MINER_HOME: '~/im' }, pkgRoot, home, exists: git }), { dir: '/Users/me/im', mode: 'env' });
  assert.deepEqual(resolveHome({ env: {}, pkgRoot, home, exists: git }), { dir: '/opt/pkg', mode: 'checkout' });
  // Installed (npm i -g): no .git, and the package folder is replaced on every upgrade.
  assert.deepEqual(resolveHome({ env: {}, pkgRoot, home, exists: () => false }), { dir: '/Users/me/.issue-miner', mode: 'installed' });
});

test('init creates config.json, .env (0600) and state/ in the home, keeps what is there; outside a checkout workspaceRoot is required', () => {
  const root = mkdtempSync(join(tmpdir(), 'im-home-'));
  const env = { ...isolatedEnv(), ISSUE_MINER_HOME: root, ISSUE_MINER_DOTENV: '1' };
  delete env.ISSUE_MINER_CONFIG;
  delete env.ISSUE_MINER_STATE_DIR;
  delete env.ISSUE_MINER_WORKSPACE_ROOT;
  delete env.LINEAR_API_KEY;
  const run = (...args) => spawnSync('node', [BIN, ...args], { cwd: PKG, env, encoding: 'utf8' });

  const first = run('init');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /created .*config\.json/);
  assert.ok(existsSync(join(root, 'state')));
  assert.equal(statSync(join(root, '.env')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), readFileSync(join(PKG, 'config.example.json'), 'utf8'));

  writeFileSync(join(root, 'config.json'), JSON.stringify({ teamKey: 'ENG', labelMap: {} }));
  const again = run('init');
  assert.match(again.stdout, /kept .*config\.json/);
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).teamKey, 'ENG');

  // Not a checkout: there is no "parent folder of the clone" to default to.
  writeFileSync(join(root, '.env'), 'LINEAR_API_KEY=test\n');
  const debug = run('debug');
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, /workspaceRoot is not set — add "workspaceRoot"/);
  rmSync(root, { recursive: true, force: true });
});

test('jobPath: the running node first; per-shell and session folders and duplicates dropped', async () => {
  const { jobPath } = await import('../dist/lib/commands/init.js');
  const path = ['/Users/me/.claude/guard/abc', '/Users/me/.local/state/fnm_multishells/123_456/bin', '/opt/homebrew/bin', '/usr/bin', '/opt/homebrew/bin', '/var/folders/x/T/y', ''].join(':');
  assert.equal(jobPath(path, '/Users/me/.local/share/fnm/node-versions/v24/installation/bin'), '/Users/me/.local/share/fnm/node-versions/v24/installation/bin:/opt/homebrew/bin:/usr/bin');
});

test('init --launchd renders the plist with the package, the home and PATH; no placeholder left', async () => {
  const { renderPlist } = await import('../dist/lib/commands/init.js');
  const xml = renderPlist({ pkgRoot: '/opt/pkg', home: '/Users/me/.issue-miner', path: '/usr/bin:/bin' });
  assert.match(xml, /<string>\/opt\/pkg\/bin\/issue-miner\.js<\/string>/);
  assert.match(xml, /<key>ISSUE_MINER_HOME<\/key>\s*<string>\/Users\/me\/\.issue-miner<\/string>/);
  assert.match(xml, /<string>\/Users\/me\/\.issue-miner\/state\/up\.log<\/string>/);
  assert.match(xml, /<string>bin\/issue-miner\.js<\/string>|issue-miner\.js<\/string>\s*<string>up<\/string>/);
  assert.match(xml, /<string>dev\.issue-miner<\/string>/);
  assert.doesNotMatch(xml, /\{\{/);
});
