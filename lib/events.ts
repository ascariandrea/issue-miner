import { appendFileSync, existsSync, openSync, readSync, closeSync, statSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import type { TownEvent } from './types.js';

/**
 * Append-only activity feed (state/events.jsonl), written by every process
 * that moves an issue: the watch loop, detached on-exit / qa-done runs, CLI
 * commands. `watch` tails it so you see transitions as they happen, even
 * though they run outside the watch process.
 *
 *   { at, id, type, msg, ...extra }
 *   type: state | launch | attention | error | info
 */

export const EVENTS_PATH = resolve(STATE_DIR, 'events.jsonl');

export function logEvent(identifier: string, type: TownEvent['type'], msg: string, extra: Record<string, unknown> = {}): void {
  try {
    appendFileSync(EVENTS_PATH, `${JSON.stringify({ at: new Date().toISOString(), id: identifier, type, msg, ...extra })}\n`);
  } catch {
    // The feed is best-effort; never break the lifecycle over it.
  }
}

/** Byte offset of the end of the feed — where a fresh tail starts. */
export function eventsEndOffset(): number {
  return existsSync(EVENTS_PATH) ? statSync(EVENTS_PATH).size : 0;
}

/** Events appended after `offset`. Returns { events, offset } for the next call. */
export function readEventsSince(offset: number): { events: TownEvent[]; offset: number } {
  if (!existsSync(EVENTS_PATH)) return { events: [], offset: 0 };
  const size = statSync(EVENTS_PATH).size;
  if (size <= offset) return { events: [], offset: size };
  const fd = openSync(EVENTS_PATH, 'r');
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  const text = buf.toString('utf8');
  // Only consume complete lines; a partial last line is read next time.
  const end = text.lastIndexOf('\n') + 1;
  return { events: parseLines(text.slice(0, end)), offset: offset + Buffer.byteLength(text.slice(0, end)) };
}

/** Last `limit` events, optionally for one issue. */
export function recentEvents({ identifier = null, limit = 30 }: { identifier?: string | null; limit?: number } = {}): TownEvent[] {
  if (!existsSync(EVENTS_PATH)) return [];
  const all = parseLines(readFileSync(EVENTS_PATH, 'utf8'));
  return (identifier ? all.filter((e) => e.id === identifier) : all).slice(-limit);
}

function parseLines(text: string): TownEvent[] {
  return text.split('\n').filter(Boolean).map((line): TownEvent | null => {
    try { return JSON.parse(line) as TownEvent; } catch { return null; }
  }).filter((e): e is TownEvent => e !== null);
}

/** Events at or after an ISO timestamp. */
export function eventsSince(fromIso: string): TownEvent[] {
  if (!existsSync(EVENTS_PATH)) return [];
  return parseLines(readFileSync(EVENTS_PATH, 'utf8')).filter((e) => e.at >= fromIso);
}
