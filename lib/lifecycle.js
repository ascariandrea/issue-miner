import { readFileSync, existsSync } from 'node:fs';
import { writeJsonAtomic, withLock } from './fsutil.js';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';

const LIFECYCLE_PATH = resolve(STATE_DIR, 'lifecycle.json');

export const STATES = [
  'triaging', 'planning', 'awaiting-approval',
  'coding', 'reviewing', 'fixing', 'opening-pr',
  'qa-briefing', 'qa-provisioning', 'qa-running', 'qa-fixing',
  'final-reviewing', 'final-fixing',
  'pr-open', 'pr-fixing', 'pr-rebasing', 'merged',
  'release-waiting', 'release-monitoring', 'released', 'release-failed', 'release-fixing',
  'closed', 'done', 'aborted', 'on-hold', 'failed',
];

/** After the merge: following the change through its deploys (lib/release.js). */
export const RELEASE_STATES = new Set(['release-waiting', 'release-monitoring', 'release-failed', 'release-fixing']);

/**
 * Default next state when a Claude session for a given stage exits cleanly.
 * Decision logic for reviewing (issues found vs clean) and fixing (round cap)
 * lives in cmdOnExit since it inspects extra state (review file, fixRound, etc).
 */
const DEFAULT_NEXT = {
  triaging: 'coding',
  planning: 'awaiting-approval',
  'awaiting-approval': 'awaiting-approval',
  coding: 'reviewing',
  reviewing: 'fixing',
  fixing: 'reviewing',
  'opening-pr': 'pr-open',
  'qa-briefing': 'qa-running',
  'qa-provisioning': 'qa-provisioning',
  'qa-running': 'qa-running',
  'qa-fixing': 'qa-briefing',
  'pr-open': 'pr-open',
  'pr-fixing': 'pr-open',
  'pr-rebasing': 'pr-open',
  'final-reviewing': 'pr-open',
  'final-fixing': 'final-reviewing',
  merged: 'merged',
  'release-waiting': 'release-waiting',
  'release-monitoring': 'release-waiting',
  released: 'released',
  'release-failed': 'release-failed',
  'release-fixing': 'release-failed',
  closed: 'closed',
  done: 'done',
  aborted: 'aborted',
  'on-hold': 'on-hold',
  failed: 'failed',
};

export function loadLifecycle() {
  if (!existsSync(LIFECYCLE_PATH)) return {};
  try {
    return JSON.parse(readFileSync(LIFECYCLE_PATH, 'utf8'));
  } catch (err) {
    // Never fall back to {}: the next update would overwrite every tracked issue.
    throw new Error(`${LIFECYCLE_PATH} is unreadable (${err.message}) — fix or restore it before continuing`);
  }
}

export function saveLifecycle(data) {
  writeJsonAtomic(LIFECYCLE_PATH, data);
}

export function getLifecycle(identifier) {
  return loadLifecycle()[identifier] ?? null;
}

export function upsertLifecycle(identifier, patch) {
  return withLock(LIFECYCLE_PATH, () => {
    const data = loadLifecycle();
    const prev = data[identifier] ?? { history: [], fixRound: 0 };
    const next = { ...prev, ...patch };
    if (patch.state && patch.state !== prev.state) {
      next.history = [...(prev.history || []), { state: patch.state, at: new Date().toISOString() }];
    }
    data[identifier] = next;
    saveLifecycle(data);
    return next;
  });
}

export function removeLifecycle(identifier) {
  withLock(LIFECYCLE_PATH, () => {
    const data = loadLifecycle();
    delete data[identifier];
    saveLifecycle(data);
  });
}

export function defaultNext(state) {
  return DEFAULT_NEXT[state] ?? state;
}

export function listByState(state) {
  const data = loadLifecycle();
  return Object.entries(data)
    .filter(([, v]) => v.state === state)
    .map(([k, v]) => ({ identifier: k, ...v }));
}
