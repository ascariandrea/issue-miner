import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

/**
 * Which of a repo's review skills to run, and checking that a session ran them.
 *
 *   orchestrator: a review skill that runs the repo's reviewer agents (its SKILL.md routes the
 *   diff to `.claude/agents/`), e.g. my's `wr-review`. Its agents already apply the other
 *   review skills' checklists (api-pr-review, graphql-schema-review), so a review runs it alone
 *   instead of every `*-review` skill: same rules, one pass. `review.skills` ({ <repo>: [..] })
 *   names them explicitly.
 *   checklists: the other review skills, which the coding agent reads to check its own work.
 */

function skillText(repoTop, name) {
  const p = resolve(repoTop, '.claude', 'skills', name, 'SKILL.md');
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

/** Review skills split into { run: [...] (what a review session runs), checklists: [...] }. */
export function planReviewSkills(repoTop, found, reviewCfg = {}) {
  const repo = repoTop ? basename(repoTop) : null;
  const configured = repo ? reviewCfg.skills?.[repo] : null;
  const orchestrators = found.filter((n) => /\.claude\/agents\b/.test(skillText(repoTop, n)));
  const run = configured?.length ? configured.filter((n) => found.includes(n)) : orchestrators.length ? [orchestrators[0]] : found;
  const checklists = found.filter((n) => !orchestrators.includes(n));
  return { run: run.length ? run : found, checklists };
}

/** Skill names a session called (Skill tool), from its stream-json log. */
export function skillsCalled(logPath) {
  if (!logPath || !existsSync(logPath)) return [];
  const text = readFileSync(logPath, 'utf8');
  return [...new Set([...text.matchAll(/"name":"Skill","input":\{"skill":"([^"]+)"/g)].map((m) => m[1].replace(/^\//, '')))];
}

/** Required skills the session did not call. */
export function missingSkills(required, logPath) {
  const called = new Set(skillsCalled(logPath));
  return (required ?? []).filter((n) => !called.has(n));
}
