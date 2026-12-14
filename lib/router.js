import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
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

function resolveProjectDir(relDir) {
  const abs = resolve(WORKSPACE_ROOT, relDir);
  if (!existsSync(abs)) {
    throw new Error(`Project dir does not exist: ${abs}`);
  }
  // No per-project sub-agent: the session works in the project dir itself and
  // relies on its CLAUDE.md / AGENTS.md (the old <workspaceRoot>/.claude/agents/<dir>.md
  // files of wr-agents v1 no longer exist).
  return { rel: relDir, abs };
}

/**
 * A project dir someone typed: relative to the workspace root ("booking"), the root's own name
 * first ("jungle/booking"), absolute, or relative to the current dir. It must exist inside the
 * workspace root. Returns { rel, abs } like routeIssue.
 */
export function projectDirFor(typed, cwd = process.cwd()) {
  const t = String(typed).replace(/[/\\]+$/, '');
  const root = WORKSPACE_ROOT;
  const tries = isAbsolute(t) ? [t] : [resolve(root, t), resolve(cwd, t)];
  const rootName = basename(root);
  if (!isAbsolute(t) && t.startsWith(`${rootName}/`)) tries.splice(1, 0, resolve(root, t.slice(rootName.length + 1)));
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  for (const abs of tries) {
    if (!existsSync(abs)) continue;
    const rel = relative(real(root), real(abs));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    return { rel: rel.split(sep).join('/'), abs: resolve(root, rel) };
  }
  throw new Error(`No project dir "${typed}" inside the workspace root ${root} (tried ${[...new Set(tries)].join(', ')}).`);
}
