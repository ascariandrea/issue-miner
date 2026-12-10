import { WORKSPACE_ROOT, STATE_DIR, CONFIG_PATH } from './config.js';
import { logEvent } from './events.js';
import { upsertLifecycle } from './lifecycle.js';
import { ensureDir, spawnQaProcess, parseQaLog, scenarioStats, describeStats, QA_POSTABLE_VERDICTS } from './qa.js';
import { header, join, unattendedLine, jobHeader, NO_LINEAR_WRITES } from './prompt.js';
import { qaValueLines, LOW_VALUE_FIELDS } from './qa-value.js';

/**
 * What issue-miner hands a QA adapter: the adapter's default export is called as
 * `(qaCfg, api)`. An adapter that lives outside this package (e.g. in
 * <home>/adapters/<name>) uses these instead of importing issue-miner's files, so it
 * keeps working wherever issue-miner is installed. Bump `version` on a breaking change.
 * See docs/qa-adapters.md.
 */
export const adapterApi = Object.freeze({
  version: 1,
  workspaceRoot: WORKSPACE_ROOT,
  stateDir: STATE_DIR,
  configPath: CONFIG_PATH,
  logEvent,
  upsertLifecycle,
  qa: Object.freeze({ ensureDir, spawnQaProcess, parseQaLog, scenarioStats, describeStats, POSTABLE_VERDICTS: QA_POSTABLE_VERDICTS }),
  prompt: Object.freeze({ header, join, unattendedLine, jobHeader, NO_LINEAR_WRITES, qaValueLines, LOW_VALUE_FIELDS }),
});
