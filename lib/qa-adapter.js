import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PKG_ROOT, CONFIG_PATH, expandHome } from './config.js';
import { parseQaLog, QA_POSTABLE_VERDICTS } from './qa.js';
import { buildQaBriefPrompt, buildQaReportPrompt } from './prompt.js';
import { adapterApi } from './adapter-api.js';

/**
 * The QA adapter: everything about *where* and *how* a PR is tested end to end.
 * The core (bin/issue-miner.js, lib/job-commands.js) owns the stages; the
 * adapter named by `qa.adapter` in config.json answers these calls. See
 * docs/qa-adapters.md for the contract.
 *
 *   qa.adapter: "command"              → adapters/command (the default)
 *               "<name>"               → adapters/<name>/index.js
 *               "./path/to/adapter.js" → a module, relative to config.json
 *
 * The module's default export is `(qaCfg, api) => adapter` (api: lib/adapter-api.js) or the
 * adapter object itself.
 * Optional members fall back to the defaults below.
 */

const DEFAULTS = {
  name: 'unnamed',
  supportsEnvs: false,
  promptContext: () => ({}),
  briefPrompt: (issue, ctx) => buildQaBriefPrompt(issue, ctx),
  parseLog: (logPath, rc) => parseQaLog(logPath, rc),
  reportDuties: (result, { comment = false } = {}) => (comment && QA_POSTABLE_VERDICTS.has(result?.verdict) ? { comment: true } : null),
  reportPrompt: (issue, ctx) => buildQaReportPrompt(issue, ctx),
  describeReport: (duties, result, prUrl) => (duties.comment ? `posting the QA result on ${prUrl}` : 'reporting the QA result'),
  findWorktree: () => null,
  logsHint: () => null,
  job: null,
};

function readRaw() {
  try { return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}

export function resolveAdapterPath(name) {
  // The built-in adapter runs compiled, next to this module (dist/adapters/command once built).
  if (!name || name === 'command') return fileURLToPath(new URL('../adapters/command/index.js', import.meta.url));
  if (name.includes('/') || name.endsWith('.js') || name.endsWith('.mjs')) {
    const p = expandHome(name);
    return isAbsolute(p) ? p : resolve(dirname(CONFIG_PATH), p);
  }
  // Your own adapters live next to your config (<home>/adapters/<name>); the built-in ones ship
  // with the package.
  const own = resolve(dirname(CONFIG_PATH), 'adapters', name, 'index.js');
  return existsSync(own) ? own : resolve(PKG_ROOT, 'adapters', name, 'index.js');
}

async function load() {
  const qa = readRaw().qa ?? {};
  const path = resolveAdapterPath(qa.adapter);
  if (!existsSync(path)) {
    const reason = `QA adapter "${qa.adapter}" not found (${path})`;
    // Only fatal when QA is used: every QA call then fails with the reason.
    return new Proxy({ ...DEFAULTS, name: `missing:${qa.adapter}`, missing: reason }, {
      get(target, key) {
        if (key === 'then' || typeof key === 'symbol') return undefined; // not a thenable
        if (key in target && typeof target[key] !== 'function') return target[key];
        return () => { throw new Error(reason); };
      },
    });
  }
  const mod = await import(pathToFileURL(path).href);
  const exported = mod.default ?? mod;
  const adapter = typeof exported === 'function' ? exported(qa, adapterApi) : exported;
  return { ...DEFAULTS, ...adapter };
}

export const qaAdapter = await load();
