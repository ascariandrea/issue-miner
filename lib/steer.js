import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';

/**
 * Steering notes: what the developer tells the agents about one issue (`issue-miner steer
 * <ID> "<note>"`, or the Steer box in Issue Miner Town). Every later session of that issue,
 * whatever its stage (Paperclip runs too), gets them in its prompt, right after the issue.
 *
 * state/steer/<ID>.jsonl: { at, text, state } per line (state: where the issue was).
 */

export const STEER_MAX = 4000;
const dir = () => resolve(STATE_DIR, 'steer');
const pathOf = (id) => resolve(dir(), `${id}.jsonl`);

export function readSteer(id) {
  const p = pathOf(id);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter((r) => r?.text);
}

export function addSteer(id, text, state = null) {
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!clean) throw new Error('The note is empty.');
  if (clean.length > STEER_MAX) throw new Error(`The note is too long (${clean.length} characters, at most ${STEER_MAX}).`);
  mkdirSync(dir(), { recursive: true });
  const row = { at: new Date().toISOString(), text: clean, state };
  appendFileSync(pathOf(id), `${JSON.stringify(row)}\n`);
  return row;
}

const when = (iso) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ');

/** Prompt lines for the issue's sessions: its notes, oldest first, the last `limit`. */
export function steerPromptLines(id, { limit = 8 } = {}) {
  const rows = readSteer(id).slice(-limit);
  if (!rows.length) return [];
  return [
    '',
    'Notes from the developer on this issue (oldest first). They come from the person who owns the work: follow them, and where they conflict with the issue text, a plan, a review or an earlier note, the newest note wins. Say in your final message how you applied the newest one.',
    ...rows.map((r) => `- [${when(r.at)} UTC${r.state ? `, during ${r.state}` : ''}] ${r.text.replace(/\n/g, '\n  ')}`),
  ];
}
