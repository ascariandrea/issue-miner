import { resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { STATE_DIR } from './config.js';

const REVIEWS_DIR = resolve(STATE_DIR, 'reviews');

function ensureDir() {
  if (!existsSync(REVIEWS_DIR)) mkdirSync(REVIEWS_DIR, { recursive: true });
}

export function reviewPath(identifier) {
  ensureDir();
  return resolve(REVIEWS_DIR, `${identifier}.json`);
}

export function readReview(identifier) {
  const p = reviewPath(identifier);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); }
  catch { return null; }
}

export function writeReview(identifier, data) {
  writeFileSync(reviewPath(identifier), JSON.stringify(data, null, 2));
}

export function clearReview(identifier) {
  const p = reviewPath(identifier);
  if (existsSync(p)) unlinkSync(p);
}

const FIX_GRADES = new Set(['blocking', 'should-fix']);

/** Issues a fix round should handle: blocking / should-fix, not needing a person. */
export function fixableIssues(review) {
  return (review?.issues ?? []).filter((i) => FIX_GRADES.has(i?.severity) && !i?.needsHuman);
}

/** Issues only a person can resolve (secrets, access, decisions): listed on the PR. */
export function humanIssues(review) {
  return (review?.issues ?? []).filter((i) => i?.needsHuman && i?.severity !== 'nit');
}

/**
 * Whether a review sends the work back to a fix round: any fixable issue, even
 * when the reviewer set hasIssues=false. Without graded issues (an older
 * review shape) hasIssues / severity decide. No review file → fix round.
 */
export function reviewBlocks(review) {
  if (!review) return true;
  const graded = (review.issues ?? []).some((i) => i?.severity);
  if (graded) return fixableIssues(review).length > 0;
  return review.hasIssues === true || review.severity === 'blocking';
}
