/**
 * Whether E2E QA is worth running for a PR (qa.lowValueSkip, on by default).
 *
 * The QA briefing may answer `mode: "low-value"` for a small, self-contained change its own
 * tests cover, with nothing only a running system would show; it then says what QA would have
 * checked, and may hand an integration risk to the post-deploy release check (`releaseNote`).
 * Linear labels override the judgment: `qa:required` always runs QA, `qa:skip` never does.
 */

import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { matchesGenerated } from './generated.js';

export const QA_LABELS = { required: 'qa:required', skip: 'qa:skip' };

const TEST_FILE = /(^|\/)(tests?|__tests__|e2e|spec)\/|\.(test|spec|e2e-spec|e2e)\.[cm]?[jt]sx?$/;
const DOC_FILE = /\.(md|mdx|txt|rst)$|(^|\/)docs?\//i;

/** qa.uiPaths for a repo: { "<repo dir>": [globs], "*": [...] } or a plain array. */
function uiGlobs(uiPaths, repoTop) {
  if (Array.isArray(uiPaths)) return uiPaths;
  return uiPaths?.[repoTop ? basename(repoTop) : ''] ?? uiPaths?.['*'] ?? [];
}

/**
 * What the PR's diff touches, for the "is E2E QA worth it" call:
 * { files, ui, tests, docs, code } (file lists; `code` = neither test nor doc), or null.
 */
/**
 * @param {string | undefined} dir
 * @param {string | null | undefined} base
 * @param {{ uiPaths?: unknown, repoTop?: string | null, run?: typeof spawnSync }} [opts]
 * @returns {{ files: string[], tests: string[], docs: string[], code: string[], ui: string[] | null } | null}
 */
export function diffSignals(dir, base, { uiPaths = [], repoTop = null, run = spawnSync } = {}) {
  if (!dir || !base) return null;
  const r = run('git', ['-C', dir, 'diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const files = r.stdout.split('\n').map((f) => f.trim()).filter(Boolean);
  const ui = uiGlobs(uiPaths, repoTop);
  const tests = files.filter((f) => TEST_FILE.test(f));
  const docs = files.filter((f) => !TEST_FILE.test(f) && DOC_FILE.test(f));
  const code = files.filter((f) => !TEST_FILE.test(f) && !DOC_FILE.test(f));
  return { files, tests, docs, code, ui: ui.length ? code.filter((f) => matchesGenerated(f, ui)) : null };
}

/**
 * What E2E QA found on this repo's earlier issues (lifecycle): { runs, fixed, pass, partial,
 * blocked, skipped }. `fixed` = issues where QA found something that needed a fix (a qa-fixing round).
 */
/**
 * @param {Record<string, any>} [lifecycle]
 * @param {string | null} [repo]
 */
export function qaTrackRecord(lifecycle = {}, repo = null) {
  const rec = { runs: 0, fixed: 0, pass: 0, partial: 0, blocked: 0, skipped: 0 };
  for (const lc of Object.values(lifecycle)) {
    if (repo && (!lc.repoTop || basename(lc.repoTop) !== repo)) continue;
    const ran = (lc.history ?? []).some((h) => h.state === 'qa-running');
    const v = lc.qa?.verdict;
    if (v === 'SKIPPED') rec.skipped += 1;
    if (!ran) continue;
    rec.runs += 1;
    if ((lc.history ?? []).some((h) => h.state === 'qa-fixing') || (lc.qaRound ?? 0) > 0) rec.fixed += 1;
    if (v === 'PASS') rec.pass += 1;
    else if (v === 'PARTIAL') rec.partial += 1;
    else if (v === 'BLOCKED' || v === 'NOT RUN' || v === 'ERROR') rec.blocked += 1;
  }
  return rec;
}

/** Only tests / docs changed: nothing a running system would show (skipped without a briefing). */
export function testsOrDocsOnly(signals) {
  return Boolean(signals && signals.files.length && !signals.code.length);
}

/** 'required' | 'skip' | null from the issue's Linear labels. */
export function qaLabelOverride(labels = []) {
  const set = new Set(labels.map((l) => String(l).trim().toLowerCase()));
  if (set.has(QA_LABELS.required)) return 'required';
  if (set.has(QA_LABELS.skip)) return 'skip';
  return null;
}

/** A briefing's "low-value" answer, normalized, or null. */
export function lowValueBrief(b) {
  if (b?.mode !== 'low-value') return null;
  const checks = Array.isArray(b.checks) ? b.checks.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim()) : [];
  const note = typeof b.releaseNote === 'string' && b.releaseNote.trim() ? b.releaseNote.trim() : null;
  return { reason: (typeof b.reason === 'string' && b.reason.trim()) || 'judged not worth an E2E run', checks, releaseNote: note };
}

/** Briefing prompt lines: when QA may be judged not worth it, and the JSON fields for it. */
export function qaValueLines({ lowValueSkip = true, override = null, costHint = null, signals = null, record = null } = {}) {
  if (override === 'required') {
    return [`The issue has the "${QA_LABELS.required}" label: write a brief (mode "brief"); do not answer "skip" or "low-value".`];
  }
  if (!lowValueSkip) return [];
  const facts = [];
  if (signals) {
    facts.push(`What the diff touches: ${signals.code.length} code file(s), ${signals.tests.length} test file(s)${signals.docs.length ? `, ${signals.docs.length} doc file(s)` : ''}${signals.ui ? `; UI code (web / admin apps): ${signals.ui.length ? signals.ui.slice(0, 6).join(', ') + (signals.ui.length > 6 ? ' …' : '') : 'none'}` : ''}.`);
  }
  if (record?.runs) {
    facts.push(`E2E QA track record on this repo: ${record.runs} runs; it found something that needed a fix on ${record.fixed}; ${record.pass} PASS, ${record.partial} PARTIAL, ${record.blocked} BLOCKED / not run. An E2E run costs a QA env, ~10–20 minutes and agent spend: run it when it can catch what the tests cannot.`);
  }
  return [
    `First decide whether an E2E run is worth it, or whether the PR's own tests are enough. Answer mode "low-value" when ALL of these hold:`,
    `1. the PR's unit / integration / e2e tests exercise the changed behaviour (added or updated in this diff, or existing tests that already hit the changed code — check, do not assume);`,
    `2. no UI change a person would see (pages, components, forms, emails, rendered text);`,
    `3. nothing that only a running system shows: calls across services, queues (RabbitMQ), a third-party integration end to end, a payment / auth / permission flow across apps, a data migration on existing data, environment config.`,
    `An API or GraphQL contract change does NOT need E2E QA by itself when the repo's API e2e tests cover the changed resolvers / endpoints (inputs, outputs, errors, permissions).`,
    ...facts,
    costHint ? `Cost of testing this PR: ${costHint}` : null,
    `When a rule fails, write a brief. For "low-value" fill "reason" (which tests cover what), "checks" (what an E2E run would have verified) and, when the change has an integration risk only production traffic shows (e.g. "the mail provider accepts the new sender address"), "releaseNote": the post-deploy release check looks at it.`,
  ].filter(Boolean);
}

/** The extra JSON fields of a "low-value" answer, for the briefing's JSON shape. */
export const LOW_VALUE_FIELDS = [
  `  "checks": ["<only for low-value: what an E2E run would have verified>"],`,
  `  "releaseNote": "<only for low-value, optional: a risk the post-deploy check should look at>",`,
];

/** Markdown comment for the PR when QA was judged not worth it. */
export function lowValueComment(identifier, lv) {
  return [
    `**E2E QA skipped: not worth an end-to-end run** (issue-miner, ${identifier})`,
    '',
    lv.reason,
    lv.checks.length ? `\nWhat an E2E run would have checked:\n${lv.checks.map((c) => `- ${c}`).join('\n')}` : null,
    lv.releaseNote ? `\nWatched after the deploy instead: ${lv.releaseNote}` : null,
    `\nAdd the \`${QA_LABELS.required}\` label on Linear and run \`issue-miner start ${identifier} --force\` to test it anyway.`,
  ].filter((x) => x !== null).join('\n');
}
