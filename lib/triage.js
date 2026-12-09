import { resolve } from 'node:path';
import { existsSync, readFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { STATE_DIR } from './config.js';

/**
 * Triage verdict written by the `triaging` stage (state/triage/<ID>.json):
 *   { verdict: "implement" | "already-done" | "on-hold" | "resume", summary, evidence: [{ what, link }] }
 *   resume adds: { branch, prUrl?, stage: "implement-more" | "review" | "open-pr" | "pr-ready" | "address-review" }
 */

const TRIAGE_DIR = resolve(STATE_DIR, 'triage');
export const VERDICTS = ['implement', 'already-done', 'on-hold', 'resume'];

/** Where resumed work continues, by triage's assessment of how far it got. */
export const RESUME_STAGES = {
  'implement-more': 'coding',
  review: 'reviewing',
  'open-pr': 'opening-pr',
  'pr-ready': null, // → QA or pr-open, decided by config (afterPrOpened)
  'address-review': 'pr-fixing',
};

/** null when a "resume" verdict is usable, else why not. */
export function resumeProblem(t) {
  if (typeof t.branch !== 'string' || !/^[\w./-]+$/.test(t.branch)) return 'resume verdict needs the existing branch name';
  if (!(t.stage in RESUME_STAGES)) return `unknown resume stage "${t.stage}"`;
  if (['pr-ready', 'address-review'].includes(t.stage) && !/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(t.prUrl ?? '')) {
    return `resume stage "${t.stage}" needs the PR url`;
  }
  return null;
}

export function triagePath(identifier) {
  if (!existsSync(TRIAGE_DIR)) mkdirSync(TRIAGE_DIR, { recursive: true });
  return resolve(TRIAGE_DIR, `${identifier}.json`);
}

export function readTriage(identifier) {
  const p = triagePath(identifier);
  if (!existsSync(p)) return null;
  try {
    const t = JSON.parse(readFileSync(p, 'utf8'));
    return VERDICTS.includes(t?.verdict) ? t : null;
  } catch {
    return null;
  }
}

export function clearTriage(identifier) {
  const p = triagePath(identifier);
  if (existsSync(p)) unlinkSync(p);
}

/** "summary — evidence1 · evidence2" for events and attention messages. */
export function describeTriage(t) {
  const evidence = (t.evidence ?? []).map((e) => [e.what, e.link].filter(Boolean).join(': ')).filter(Boolean);
  return [t.summary, evidence.length ? `evidence: ${evidence.join(' · ')}` : null].filter(Boolean).join(' — ');
}
