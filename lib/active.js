import { readdirSync, writeFileSync, unlinkSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { writeJsonAtomic } from './fsutil.js';

const ACTIVE_DIR = resolve(STATE_DIR, 'active');

function activePath(identifier) {
  return resolve(ACTIVE_DIR, `${identifier}.json`);
}

function ensureDir() {
  if (!existsSync(ACTIVE_DIR)) mkdirSync(ACTIVE_DIR, { recursive: true });
}

export function listActive() {
  ensureDir();
  return readdirSync(ACTIVE_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try { return JSON.parse(readFileSync(resolve(ACTIVE_DIR, f), 'utf8')); }
      catch { return null; }
    })
    .filter(Boolean);
}

/** The issue's session when its process is still running (headless pid alive), else null. */
export function liveSession(identifier) {
  let entry;
  try { entry = JSON.parse(readFileSync(activePath(identifier), 'utf8')); } catch { return null; }
  if (!entry?.pid) return null;
  try { process.kill(entry.pid, 0); return entry; }
  catch (err) { return err.code === 'EPERM' ? entry : null; }
}

/** Sessions that take a concurrency slot (short release checks do not: `offSlot`). */
export function countActive() {
  return listActive().filter((a) => !a.offSlot).length;
}

export function markActive(entry) {
  ensureDir();
  writeFileSync(activePath(entry.identifier), JSON.stringify({
    identifier: entry.identifier,
    title: entry.title,
    projectRel: entry.projectRel,
    agent: entry.agent,
    sessionId: entry.sessionId ?? null,
    windowId: entry.windowId ?? null,
    tabIndex: entry.tabIndex ?? null,
    ...(entry.offSlot ? { offSlot: true } : {}),
    spawnedAt: new Date().toISOString(),
  }, null, 2));
}

export function updateActive(identifier, patch) {
  ensureDir();
  const file = activePath(identifier);
  if (!existsSync(file)) return;
  let current;
  try { current = JSON.parse(readFileSync(file, 'utf8')); } catch { return; }
  writeJsonAtomic(file, { ...current, ...patch });
}

export function clearActive(identifier) {
  const file = resolve(ACTIVE_DIR, `${identifier}.json`);
  if (existsSync(file)) {
    unlinkSync(file);
    return true;
  }
  return false;
}

export function clearAllActive() {
  ensureDir();
  for (const f of readdirSync(ACTIVE_DIR)) {
    if (f.endsWith('.json')) unlinkSync(resolve(ACTIVE_DIR, f));
  }
}

const PAUSE_DIR = resolve(STATE_DIR, 'paused');
function ensurePauseDir() {
  if (!existsSync(PAUSE_DIR)) mkdirSync(PAUSE_DIR, { recursive: true });
}

export function isPaused(identifier) {
  return existsSync(resolve(PAUSE_DIR, `${identifier}.pause`));
}

export function setPaused(identifier) {
  ensurePauseDir();
  writeFileSync(resolve(PAUSE_DIR, `${identifier}.pause`), new Date().toISOString());
}

export function clearPaused(identifier) {
  const file = resolve(PAUSE_DIR, `${identifier}.pause`);
  if (existsSync(file)) {
    unlinkSync(file);
    return true;
  }
  return false;
}

export function listPaused() {
  ensurePauseDir();
  return readdirSync(PAUSE_DIR)
    .filter((f) => f.endsWith('.pause'))
    .map((f) => f.replace(/\.pause$/, ''));
}
