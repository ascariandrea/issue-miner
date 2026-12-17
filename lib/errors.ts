import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { EVENTS_PATH } from './events.js';
import { writeJsonAtomic } from './fsutil.js';
import type { TownEvent } from './types.js';

/**
 * Errors, in one place, to fix as they come up:
 *   - state/errors.jsonl: what has no other trace — a CLI command that threw, a crash
 *     (uncaught), an error in the town page or an action it ran that failed;
 *   - events.jsonl: the `error` events issue-miner already logs (a launch failed, a job failed,
 *     Linear sync failed…) and the attention lines of a stage that stopped on a non-zero exit.
 * `issue-miner errors` groups them by kind (`sig`: the message with ids, numbers, paths and
 * links taken out). `errors ack <sig>` hides a kind until it happens again.
 *
 *   { at, source: cli | crash | town | town-action, msg, id?, cmd?, stack? }
 */
export const ERRORS_PATH = resolve(STATE_DIR, 'errors.jsonl');
const ACK_PATH = resolve(STATE_DIR, 'errors-ack.json');
const MAX_MSG = 600;
const MAX_STACK = 2000;

export type ErrorSource = 'cli' | 'crash' | 'town' | 'town-action' | 'event' | 'stage';

/** One error, from errors.jsonl or derived from an event. */
export interface ErrorEntry {
  at: string;
  source: ErrorSource;
  msg: string;
  id?: string | null;
  cmd?: string | null;
  stack?: string | null;
}

/** A kind of error (same sig), as `issue-miner errors` and the town list it. */
export interface ErrorGroup {
  sig: string;
  count: number;
  first: string;
  last: string;
  sources: ErrorSource[];
  ids: string[];
  sample: string;
  stack: string | null;
  cmd: string | null;
  acked: string | null;
}

/** sig → when it was acknowledged (ISO). */
export type ErrorAcks = Record<string, string>;

/** Append one error (never throws: reporting must not break what failed). */
export function recordError({ source, msg, id = null, cmd = null, stack = null, at = new Date().toISOString() }: { source: ErrorSource; msg: unknown; id?: string | null; cmd?: string | null; stack?: unknown; at?: string }): void {
  try {
    const entry = { at, source, msg: String(msg ?? '').slice(0, MAX_MSG), ...(id ? { id } : {}), ...(cmd ? { cmd } : {}), ...(stack ? { stack: String(stack).slice(0, MAX_STACK) } : {}) };
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(ERRORS_PATH, `${JSON.stringify(entry)}\n`);
  } catch { /* best effort */ }
}

/** The kind of an error: the message with what changes between occurrences taken out. */
export function errorSig(msg: unknown): string {
  return (String(msg ?? '').split(' — ')[0] ?? '')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(?:~|\/(?:Users|home|private|var|tmp|opt))\/\S+/g, '<path>')
    .replace(/`[^`]*`/g, '<cmd>')
    .replace(/\b[A-Za-z][A-Za-z0-9]*-\d+\b/g, '<id>')
    .replace(/\b[a-z0-9-]+\/[a-z0-9._-]+#\d+/gi, '<pr>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function readJsonl<T extends { at: string }>(path: string, since: string | null): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line) as T; if (!since || e.at >= since) out.push(e); } catch { /* a torn line */ }
  }
  return out;
}

/** A stage that stopped on a non-zero exit says so in its attention line. */
const STAGE_CRASH = /stage stopped \(exit \d+\)|session exited with code [1-9]|launch failed/;

/** Every error since `since` (ISO), from both files, oldest first. */
export function collectErrors({ since = null, errorsPath = ERRORS_PATH, eventsPath = EVENTS_PATH }: { since?: string | null; errorsPath?: string; eventsPath?: string } = {}): ErrorEntry[] {
  const own = readJsonl<ErrorEntry>(errorsPath, since);
  const fromEvents = readJsonl<TownEvent>(eventsPath, since)
    .filter((e) => e.type === 'error' || (e.type === 'attention' && STAGE_CRASH.test(e.msg ?? '')))
    .map((e): ErrorEntry => ({ at: e.at, source: e.type === 'error' ? 'event' : 'stage', msg: String(e.msg ?? ''), id: e.id ?? null }));
  return [...own, ...fromEvents].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

export function readAcks(path = ACK_PATH): ErrorAcks {
  try { return JSON.parse(readFileSync(path, 'utf8')) as ErrorAcks; } catch { return {}; }
}
/** Hide these kinds until they happen again (after now). */
export function ackErrors(sigs: Iterable<string>, path = ACK_PATH, now = new Date().toISOString()): ErrorAcks {
  const acks = readAcks(path);
  for (const s of sigs) acks[s] = now;
  writeJsonAtomic(path, acks);
  return acks;
}

/**
 * Group errors by kind, newest kind first: count, first / last seen, the latest message and
 * stack, the sources and the ids it hit. An acknowledged kind is left out unless it happened
 * again after its ack (then only the occurrences since count).
 */
export function groupErrors(errors: ErrorEntry[], { acks = {}, all = false }: { acks?: ErrorAcks; all?: boolean } = {}): ErrorGroup[] {
  type Building = Omit<ErrorGroup, 'sources' | 'ids' | 'acked'> & { sources: Set<ErrorSource>; ids: Set<string> };
  const groups = new Map<string, Building>();
  for (const e of errors) {
    const sig = errorSig(e.msg);
    const ack = acks[sig];
    if (!all && ack && e.at <= ack) continue;
    const g: Building = groups.get(sig) ?? { sig, count: 0, first: e.at, last: e.at, sources: new Set(), ids: new Set(), sample: e.msg, stack: null, cmd: null };
    g.count += 1; g.last = e.at; g.sample = e.msg;
    if (e.stack) g.stack = e.stack;
    if (e.cmd) g.cmd = e.cmd;
    g.sources.add(e.source);
    if (e.id) g.ids.add(e.id);
    groups.set(sig, g);
  }
  return [...groups.values()]
    .map((g): ErrorGroup => ({ ...g, sources: [...g.sources], ids: [...g.ids], acked: acks[g.sig] ?? null }))
    .sort((a, b) => (a.last < b.last ? 1 : -1));
}
