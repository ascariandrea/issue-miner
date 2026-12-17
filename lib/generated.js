import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { matchesGlob } from 'node:path';

/**
 * Generated files (cfg.review): files a generator or a bot owns, never edited by hand in a PR.
 *
 *   - `generatedPaths`: globs, matched against repo-relative paths ("docs/** /api-*.md").
 *   - bot-owned: most of the file's recent commits on the default branch come from a bot
 *     (author name or email matching `botAuthors`, plus anything "[bot]"), e.g. API docs a
 *     workflow regenerates after each merge. A hand edit there is overwritten or conflicts.
 */

const BOT_COMMITS = 10; // recent commits of a file looked at
const BOT_SHARE = 0.7; // share of them by a bot to call it bot-owned

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

export function isBotAuthor(name, email, botAuthors = []) {
  const who = `${name ?? ''} ${email ?? ''}`.toLowerCase();
  if (who.includes('[bot]')) return true;
  return botAuthors.some((b) => b && who.includes(String(b).toLowerCase()));
}

/** Whether `authors` ([{ name, email }], newest first) say the file is bot-owned. */
export function botOwned(authors, botAuthors = []) {
  if (authors.length < 2) return false;
  if (!isBotAuthor(authors[0].name, authors[0].email, botAuthors)) return false;
  const bots = authors.filter((a) => isBotAuthor(a.name, a.email, botAuthors)).length;
  return bots / authors.length >= BOT_SHARE;
}

export function matchesGenerated(file, globs = []) {
  return globs.some((g) => {
    try { return matchesGlob(file, g); } catch { return false; }
  });
}

/** The default branch ref the diff starts from (origin/HEAD, else origin/main). */
export function defaultBase(dir) {
  const head = git(dir, ['rev-parse', '--abbrev-ref', 'origin/HEAD'])?.trim();
  return head && head !== 'origin/HEAD' ? head : 'origin/main';
}

/**
 * Generated files this branch changes (vs `base`, default the default branch):
 * [{ file, why: 'glob' | 'bot' }]. Empty when git fails.
 */
/**
 * @param {string | undefined} dir
 * @param {{ base?: string | null, generatedPaths?: string[], botAuthors?: string[] }} [opts]
 * @returns {{ file: string, why: 'glob' | 'bot' }[]}
 */
export function touchedGeneratedFiles(dir, { base = null, generatedPaths = [], botAuthors = [] } = {}) {
  if (!dir) return [];
  const from = base ?? defaultBase(dir);
  const changed = git(dir, ['diff', '--name-only', `${from}...HEAD`]);
  if (!changed) return [];
  const out = [];
  const authorBase = from.startsWith('origin/') ? from : defaultBase(dir);
  for (const file of changed.split('\n').filter(Boolean)) {
    if (matchesGenerated(file, generatedPaths)) { out.push({ file, why: 'glob' }); continue; }
    const log = git(dir, ['log', `-${BOT_COMMITS}`, '--format=%an%x09%ae', authorBase, '--', file]);
    if (!log) continue; // new file, or no history on the base
    const authors = log.split('\n').filter(Boolean).map((l) => { const [name, email] = l.split('\t'); return { name, email }; });
    if (botOwned(authors, botAuthors)) out.push({ file, why: 'bot' });
  }
  return out;
}

/**
 * Is this one file generated: { why: 'glob' | 'bot' } or null. `file` is absolute or relative to
 * `cwd`; repo-relative globs and the default branch's history decide (as touchedGeneratedFiles).
 */
export function generatedFile(file, { cwd = process.cwd(), generatedPaths = [], botAuthors = [] } = {}) {
  if (!file) return null;
  const abs = file.startsWith('/') ? file : `${cwd.replace(/\/$/, '')}/${file}`;
  const dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
  const near = existsDir(dir);
  const top = git(near, ['rev-parse', '--show-toplevel'])?.trim();
  if (!top) return null;
  // Symlinked paths (macOS /var → /private/var): compare real paths.
  let real = abs;
  try { real = realpathSync(near) + abs.slice(near.length); } catch { /* keep abs */ }
  const rel = real.startsWith(`${top}/`) ? real.slice(top.length + 1) : null;
  if (!rel) return null;
  if (matchesGenerated(rel, generatedPaths)) return { file: rel, why: 'glob' };
  const log = git(top, ['log', `-${BOT_COMMITS}`, '--format=%an%x09%ae', defaultBase(top), '--', rel]);
  if (!log) return null;
  const authors = log.split('\n').filter(Boolean).map((l) => { const [name, email] = l.split('\t'); return { name, email }; });
  return botOwned(authors, botAuthors) ? { file: rel, why: 'bot' } : null;
}

/** The nearest existing directory at or above `dir` (a Write may create new dirs). */
function existsDir(dir) {
  let d = dir;
  while (d && d !== '/' && !existsSync(d)) d = d.slice(0, d.lastIndexOf('/')) || '/';
  return d || '/';
}

/** Blocking review findings for generated files the branch changes by hand. */
export function generatedFindings(touched, base) {
  return touched.map(({ file, why }) => ({
    severity: 'blocking',
    needsHuman: false,
    file,
    line: null,
    problem: why === 'glob'
      ? `generated file (review.generatedPaths) edited by hand: its generator owns it.`
      : `bot-owned file (most of its recent commits on the default branch are a bot's: it is regenerated after merge) edited by hand.`,
    suggestion: `Revert it: \`git checkout ${base} -- ${file}\` and commit. If the change matters, make it in the source the file is generated from.`,
    source: 'generated-guard',
  }));
}

/** Prompt lines for sessions that write or review code. */
export function generatedPromptLines(review = {}, touched = []) {
  const globs = review.generatedPaths ?? [];
  const lines = [
    `Generated files are never edited by hand — not by you, and never asked for in a review finding: ${globs.length ? `${globs.join(', ')}, and ` : ''}any file whose recent history on the default branch is mostly a bot's commits (check \`git log -5 --format=%an -- <file>\`), e.g. docs a workflow regenerates after merge. Change the source they are generated from instead; when the generator runs in this repo as part of the change (a schema dump the build writes and the repo commits), run it rather than editing its output.`,
  ];
  if (touched.length) lines.push(`This branch already changes generated files: ${touched.map((t) => t.file).join(', ')} — these edits must be reverted.`);
  return lines;
}
