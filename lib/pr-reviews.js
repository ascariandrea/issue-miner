import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { writeJsonAtomic } from './fsutil.js';

const PR_REVIEWS_PATH = resolve(STATE_DIR, 'pr-reviews.json');

/**
 * Per-PR review tracking. Keyed by PR url. Each entry records the last reviewed
 * SHA + timestamp so we re-review only when the head ref changes.
 *
 *   {
 *     "https://github.com/acme/booking/pull/123": {
 *       "lastSha": "abc123…",
 *       "lastReviewedAt": "2026-06-17T10:11:12Z"
 *     }
 *   }
 */
export function loadPrReviews() {
  if (!existsSync(PR_REVIEWS_PATH)) return {};
  try { return JSON.parse(readFileSync(PR_REVIEWS_PATH, 'utf8')); }
  catch { return {}; }
}

export function savePrReviews(data) {
  writeJsonAtomic(PR_REVIEWS_PATH, data);
}

/** True if this PR's current head SHA hasn't been reviewed yet. */
export function needsReview(pr) {
  const data = loadPrReviews();
  const prev = data[pr.url];
  if (!prev) return true;
  return prev.lastSha !== pr.headRefOid;
}

export function markReviewed(pr) {
  const data = loadPrReviews();
  data[pr.url] = {
    lastSha: pr.headRefOid,
    lastReviewedAt: new Date().toISOString(),
  };
  savePrReviews(data);
}

/** Stable identifier used for active-session locking, e.g. `PR-booking-#123`. */
export function prIdentifier(pr) {
  const repoShort = pr.repo.split('/').pop();
  return `PR-${repoShort}-${pr.number}`;
}
