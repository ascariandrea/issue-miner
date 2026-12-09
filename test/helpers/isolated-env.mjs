import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Env for spawning the CLI in a test: its own minimal config, state dir and a fake Linear
 * key, so a test never reads (or writes) the developer's own config.json and state/.
 */
export function isolatedEnv({ state = mkdtempSync(join(tmpdir(), 'issue-miner-state-')), config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'issue-miner-config-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ teamKey: 'ENG', labelMap: {}, terminalApp: 'headless', ...config }));
  return { ...process.env, ISSUE_MINER_CONFIG: path, ISSUE_MINER_STATE_DIR: state, LINEAR_API_KEY: 'test', ISSUE_MINER_DOTENV: '0', ISSUE_MINER_STATUSBAR_CACHE: join(dir, 'no-statusbar-cache'), NO_COLOR: '1', FORCE_COLOR: '0' };
}
