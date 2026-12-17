import { readdirSync, writeFileSync, unlinkSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { STATE_DIR } from './config.js';
import { writeJsonAtomic } from './fsutil.js';

/**
 * A running agent session that holds (or, offSlot, does not hold) a concurrency slot:
 * state/active/<ID>.json. markActive writes it; the spawner adds the process (pid, logPath).
 */
export interface ActiveEntry {
  identifier: string;
  title?: string;
  projectRel?: string;
  agent?: string;
  sessionId?: string | null;
  windowId?: string | number | null;
  tabIndex?: number | null;
  offSlot?: boolean;
  spawnedAt?: string;
  pid?: number;
  logPath?: string | null;
  stage?: string;
  [extra: string]: unknown;
}

type Errno = NodeJS.ErrnoException;

const ACTIVE_DIR = resolve(STATE_DIR, 'active');

function activePath(identifier: string): string {
  return resolve(ACTIVE_DIR, `${identifier}.json`);
}

function ensureDir(): void {
  if (!existsSync(ACTIVE_DIR)) mkdirSync(ACTIVE_DIR, { recursive: true });
}

export function listActive(): ActiveEntry[] {
  ensureDir();
  return readdirSync(ACTIVE_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f): ActiveEntry | null => {
      try { return JSON.parse(readFileSync(resolve(ACTIVE_DIR, f), 'utf8')) as ActiveEntry; }
      catch { return null; }
    })
    .filter((e): e is ActiveEntry => e !== null);
}

/** The issue's session when its process is still running (headless pid alive), else null. */
export function liveSession(identifier: string): ActiveEntry | null {
  let entry: ActiveEntry | null = null;
  try { entry = JSON.parse(readFileSync(activePath(identifier), 'utf8')) as ActiveEntry; } catch { /* none */ }
  if (entry?.pid) {
    try { process.kill(entry.pid, 0); return entry; }
    catch (err) { if ((err as Errno).code === 'EPERM') return entry; }
  }
  // A Paperclip waiter outlives its active entry (resumed or reattached under another pid, or
  // the entry cleared by an older session's exit): a second stage would start a duplicate run.
  const waiter = paperclipWaiter(identifier);
  return waiter ? { identifier, pid: waiter, stage: 'paperclip' } : null;
}

/**
 * While on-exit finishes a stage (the gate checks, the transition) the issue has no active
 * entry, but it is not free: a launch then starts the stage that is just ending a second time.
 * on-exit leaves `active/<ID>.exiting` (not a .json: it holds no slot) for that while.
 */
const exitingPath = (identifier: string): string => resolve(ACTIVE_DIR, `${identifier}.exiting`);
export function markExiting(identifier: string): void {
  ensureDir();
  writeFileSync(exitingPath(identifier), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
}
/** Removes this process's marker (not another on-exit's, should one have taken over). */
export function clearExiting(identifier: string): void {
  try {
    const m = JSON.parse(readFileSync(exitingPath(identifier), 'utf8'));
    if (m.pid === process.pid) unlinkSync(exitingPath(identifier));
  } catch { /* none */ }
}
/** The pid of another process still finishing the issue's last stage (on-exit), or null. */
export function finishingElsewhere(identifier: string): number | null {
  let m: { pid?: number } | null;
  try { m = JSON.parse(readFileSync(exitingPath(identifier), 'utf8')) as { pid?: number }; } catch { return null; }
  if (!m?.pid || ancestors().has(m.pid)) return null; // on-exit launching the next stage itself
  try { process.kill(m.pid, 0); } catch (err) { if ((err as Errno).code !== 'EPERM') { try { unlinkSync(exitingPath(identifier)); } catch { /* gone */ } return null; } }
  return m.pid;
}

/** The pid of a live `issue-miner paperclip-stage <ID> --run …` process, or null. */
export function paperclipWaiter(identifier: string): number | null {
  const res = spawnSync('pgrep', ['-f', `paperclip-stage ${identifier} --run `], { encoding: 'utf8' });
  const mine = ancestors();
  // Not this process or its parents (on-exit runs inside the stage's own wrapper), and only a
  // run of this state dir: another home (a pilot overlay, a test) may use the same identifier.
  const ours = (pid: number): boolean => {
    const cmd = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';
    const run = cmd.match(new RegExp(`paperclip-stage ${identifier} --run (\\S+)`))?.[1];
    return Boolean(run) && existsSync(resolve(STATE_DIR, 'paperclip', `${identifier}-${run}.launch.json`));
  };
  const pids = (res.stdout ?? '').split(/\s+/).filter(Boolean).map(Number).filter((p) => p && !mine.has(p));
  return pids.find(ours) ?? null;
}

function ancestors(): Set<number> {
  const seen = new Set([process.pid]);
  let pid = process.ppid;
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const r = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' });
    pid = Number((r.stdout ?? '').trim()) || 0;
  }
  return seen;
}

/** Sessions that take a concurrency slot (short release checks do not: `offSlot`). */
export function countActive(): number {
  return listActive().filter((a) => !a.offSlot).length;
}

export function markActive(entry: ActiveEntry): void {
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

export function updateActive(identifier: string, patch: Partial<ActiveEntry>): void {
  ensureDir();
  const file = activePath(identifier);
  if (!existsSync(file)) return;
  let current: ActiveEntry;
  try { current = JSON.parse(readFileSync(file, 'utf8')); } catch { return; }
  writeJsonAtomic(file, { ...current, ...patch });
}

export function clearActive(identifier: string): boolean {
  const file = resolve(ACTIVE_DIR, `${identifier}.json`);
  if (existsSync(file)) {
    unlinkSync(file);
    return true;
  }
  return false;
}

export function clearAllActive(): void {
  ensureDir();
  for (const f of readdirSync(ACTIVE_DIR)) {
    if (f.endsWith('.json')) unlinkSync(resolve(ACTIVE_DIR, f));
  }
}

const PAUSE_DIR = resolve(STATE_DIR, 'paused');
function ensurePauseDir(): void {
  if (!existsSync(PAUSE_DIR)) mkdirSync(PAUSE_DIR, { recursive: true });
}

export function isPaused(identifier: string): boolean {
  return existsSync(resolve(PAUSE_DIR, `${identifier}.pause`));
}

export function setPaused(identifier: string): void {
  ensurePauseDir();
  writeFileSync(resolve(PAUSE_DIR, `${identifier}.pause`), new Date().toISOString());
}

export function clearPaused(identifier: string): boolean {
  const file = resolve(PAUSE_DIR, `${identifier}.pause`);
  if (existsSync(file)) {
    unlinkSync(file);
    return true;
  }
  return false;
}

export function listPaused(): string[] {
  ensurePauseDir();
  return readdirSync(PAUSE_DIR)
    .filter((f) => f.endsWith('.pause'))
    .map((f) => f.replace(/\.pause$/, ''));
}
