import { writeFileSync, renameSync, mkdirSync, rmdirSync, statSync } from 'node:fs';

/**
 * State files are written by several processes at once (watch, detached
 * on-exit / qa-done runs, CLI commands).
 *
 * writeAtomic: write a temp file and rename it over the target, so a reader
 * never sees a half-written file.
 *
 * withLock: serialize read-modify-write cycles on one file across processes,
 * so two updates to different issues do not overwrite each other.
 */

export function writeAtomic(path: string, content: string | Uint8Array): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

export function writeJsonAtomic(path: string, data: unknown): void {
  writeAtomic(path, JSON.stringify(data, null, 2));
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 15000;

export function withLock<T>(path: string, fn: () => T): T {
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      mkdirSync(lock);
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // A holder that died mid-update must not block everyone forever.
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmdirSync(lock);
      } catch { /* released meanwhile */ }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`);
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try { rmdirSync(lock); } catch { /* already gone */ }
  }
}
