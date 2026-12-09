import { isProjectPaused } from './scheduler.js';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { QUEUE_PATH, SEEN_PATH, STATE_DIR } from './config.js';
import { writeJsonAtomic } from './fsutil.js';

function ensureStateDir() {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(path, data) {
  ensureStateDir();
  writeJsonAtomic(path, data);
}

export function loadQueue() {
  return readJson(QUEUE_PATH, { items: [], lastPolledAt: null });
}

export function saveQueue(queue) {
  writeJson(QUEUE_PATH, queue);
}

export function loadSeen() {
  return readJson(SEEN_PATH, {});
}

export function saveSeen(seen) {
  writeJson(SEEN_PATH, seen);
}

export function enqueueIssue(queue, entry) {
  const existing = queue.items.find((i) => i.id === entry.id);
  if (existing) {
    Object.assign(existing, entry);
  } else {
    queue.items.push(entry);
  }
}

export function removeFromQueue(queue, identifier) {
  queue.items = queue.items.filter((i) => i.identifier !== identifier);
}

/**
 * Drop queue entries for issues that are already tracked (they have a lifecycle entry).
 * The poll never queues a tracked issue, so such an entry is stale: typically a second
 * watcher saved a queue.json it read before the issue started. Launching it would seed
 * the issue again (back to triaging) over its running stage. Returns the dropped entries.
 */
export function dropTracked(queue, isTracked) {
  const dropped = queue.items.filter((i) => isTracked(i.identifier));
  if (dropped.length) queue.items = queue.items.filter((i) => !isTracked(i.identifier));
  return dropped;
}

/** The first queued issue whose Linear project is not paused. */
export function takeNext(queue) {
  return queue.items.find((i) => !isProjectPaused(i)) ?? null;
}
