import { readFileSync, existsSync } from 'node:fs';
import { writeJsonAtomic, withLock } from './fsutil.js';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import type { State } from './states.js';
import type { Lifecycle, LifecyclePatch, LifecycleRecord } from './types.js';

export { STATES, RELEASE_STATES } from './states.js';

const LIFECYCLE_PATH = resolve(STATE_DIR, 'lifecycle.json');

/**
 * Default next state when a Claude session for a given stage exits cleanly.
 * Decision logic for reviewing (issues found vs clean) and fixing (round cap)
 * lives in cmdOnExit since it inspects extra state (review file, fixRound, etc).
 */
const DEFAULT_NEXT: Record<State, State> = {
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

export function loadLifecycle(): Lifecycle {
  if (!existsSync(LIFECYCLE_PATH)) return {};
  try {
    return JSON.parse(readFileSync(LIFECYCLE_PATH, 'utf8')) as Lifecycle;
  } catch (err) {
    // Never fall back to {}: the next update would overwrite every tracked issue.
    throw new Error(`${LIFECYCLE_PATH} is unreadable (${(err as Error).message}) — fix or restore it before continuing`);
  }
}

export function saveLifecycle(data: Lifecycle): void {
  writeJsonAtomic(LIFECYCLE_PATH, data);
}

export function getLifecycle(identifier: string): LifecycleRecord | null {
  return loadLifecycle()[identifier] ?? null;
}

/**
 * Merge `patch` into the issue's record (a fresh one if untracked) under the file lock, and
 * append a history entry when the state changes. A field set to undefined is dropped on save.
 */
export function upsertLifecycle(identifier: string, patch: LifecyclePatch): LifecycleRecord {
  return withLock(LIFECYCLE_PATH, () => {
    const data = loadLifecycle();
    const prev = data[identifier] ?? ({ history: [], fixRound: 0 } as unknown as LifecycleRecord);
    const next: LifecycleRecord = { ...prev, ...patch };
    if (patch.state && patch.state !== prev.state) {
      next.history = [...(prev.history || []), { state: patch.state, at: new Date().toISOString() }];
    }
    data[identifier] = next;
    saveLifecycle(data);
    return next;
  });
}

export function removeLifecycle(identifier: string): void {
  withLock(LIFECYCLE_PATH, () => {
    const data = loadLifecycle();
    delete data[identifier];
    saveLifecycle(data);
  });
}

/** Where a stage's session goes when it ends cleanly, unless on-exit decides otherwise. */
export function defaultNext(state: State | string): State | string {
  return DEFAULT_NEXT[state as State] ?? state;
}

export function listByState(state: State): (LifecycleRecord & { identifier: string })[] {
  const data = loadLifecycle();
  return Object.entries(data)
    .filter(([, v]) => v.state === state)
    .map(([k, v]) => ({ identifier: k, ...v }));
}
