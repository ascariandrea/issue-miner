import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';

/**
 * Missed findings: problems a person still found on a PR after issue-miner's own reviews
 * (`issue-miner missed <ID|PR> "<finding>"`). They go straight into the coding and review
 * prompts of that repo ("known misses"), and `issue-miner learn <repo>` turns them into rules
 * in the repo itself (CLAUDE.md / AGENTS.md, review skill checklists) with a draft PR.
 *
 * state/missed.jsonl: { at, repo, issue, pr, text, learnedAt?, learnPr? } per line.
 */

const MISSED_PATH = () => resolve(STATE_DIR, 'missed.jsonl');

export function readMissed() {
  const p = MISSED_PATH();
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

export function addMissed(entry) {
  const row = { at: new Date().toISOString(), ...entry };
  appendFileSync(MISSED_PATH(), `${JSON.stringify(row)}\n`);
  return row;
}

/** Mark the given entries (by `at`) as handed to a learn session. */
export function markLearned(ats, patch) {
  const set = new Set(ats);
  const rows = readMissed().map((r) => (set.has(r.at) ? { ...r, ...patch } : r));
  writeFileSync(MISSED_PATH(), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

/** The repo's misses, newest first, at most `limit`. */
export function missedFor(repo, { limit = 15, unlearnedOnly = false } = {}) {
  if (!repo) return [];
  return readMissed()
    .filter((r) => r.repo === repo && (!unlearnedOnly || !r.learnedAt))
    .reverse()
    .slice(0, limit);
}

/** Prompt lines: what people still found after issue-miner's reviews in this repo. */
export function missedPromptLines(repo, { role = 'write' } = {}) {
  const rows = missedFor(repo);
  if (!rows.length) return [];
  return [
    `Known misses in ${repo}: problems a developer still found on earlier issue-miner PRs after its own reviews. ${role === 'review' ? 'Check this diff for each kind explicitly.' : 'Do not repeat them.'}`,
    ...rows.map((r) => `- ${r.text}${r.pr ? ` (${r.pr})` : ''}`),
  ];
}
