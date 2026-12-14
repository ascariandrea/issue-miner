import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { WORKSPACE_ROOT } from './config.js';

/**
 * Resolve a Linear issue to a project directory in the workspace root.
 * Strategy:
 *  1. Match issue labels against config.labelMap (first hit wins). Exact name
 *     wins; otherwise the match is case-insensitive ("MyApp" → "myapp").
 *     A hit whose dir does not exist (stale labelMap entry) is skipped with a
 *     warning, so the issue's other labels still route it.
 *  2. If config.fallbackDir set, use it.
 *  3. Otherwise return null — caller decides whether to skip or open at the workspace root.
 */
export function routeIssue(issue, cfg) {
  for (const label of issue.labels) {
    const dir = lookupLabelDir(cfg.labelMap, label);
    if (!dir) continue;
    if (!existsSync(resolve(WORKSPACE_ROOT, dir))) {
      warnMissingDir(label, dir);
      continue;
    }
    return resolveProjectDir(dir);
  }
  if (cfg.fallbackDir) return resolveProjectDir(cfg.fallbackDir);
  return null;
}

const warned = new Set();

function warnMissingDir(label, dir) {
  const key = `${label}→${dir}`;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[route] label "${label}" maps to ${dir}, which does not exist under ${WORKSPACE_ROOT}: ignored (fix labelMap in config.json)`);
}

function lookupLabelDir(labelMap, label) {
  if (Object.hasOwn(labelMap, label)) return labelMap[label];
  const wanted = label.toLowerCase();
  for (const [name, dir] of Object.entries(labelMap)) {
    if (name.toLowerCase() === wanted) return dir;
  }
  return null;
}

export function resolveProjectDir(relDir) {
  const abs = resolve(WORKSPACE_ROOT, relDir);
  if (!existsSync(abs)) {
    throw new Error(`Project dir does not exist: ${abs}`);
  }
  // No per-project sub-agent: the session works in the project dir itself and
  // relies on its CLAUDE.md / AGENTS.md (the old <workspaceRoot>/.claude/agents/<dir>.md
  // files of wr-agents v1 no longer exist).
  return { rel: relDir, abs };
}
