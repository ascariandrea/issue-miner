// Generated-file guard: a branch that edits a generated or bot-owned file by hand gets a
// blocking finding, and the review / fix prompts say so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { touchedGeneratedFiles, generatedFindings, botOwned, isBotAuthor } from '../dist/lib/generated.js';
import { buildFixPrompt, buildReReviewPrompt, buildReviewPrompt } from '../dist/lib/prompt.js';

function git(dir, args, author) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  if (author) Object.assign(env, { GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: `${author}@x.test`, GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: `${author}@x.test` });
  const r = spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function commit(dir, file, text, author) {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', `${author}: ${file}`], author);
}

test('bot authorship: "[bot]" always, configured names, most recent commits', () => {
  assert.equal(isBotAuthor('renovate[bot]', 'x'), true);
  assert.equal(isBotAuthor('acme-bots', '1+acme-bots@users.noreply.github.com', ['acme-bots']), true);
  assert.equal(isBotAuthor('Jane', 'jane@x'), false);
  const bot = { name: 'docs-bot', email: 'b' };
  const human = { name: 'Jane', email: 'j' };
  assert.equal(botOwned([bot, bot, bot, human], ['docs-bot']), true);
  assert.equal(botOwned([human, bot, bot, bot], ['docs-bot']), false, 'last edit by a person');
  assert.equal(botOwned([bot, human, human], ['docs-bot']), false);
  assert.equal(botOwned([bot], ['docs-bot']), false, 'one commit says little');
});

test('touchedGeneratedFiles: bot-owned and globbed files the branch changes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-gen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q', '-b', 'main']);
  commit(dir, 'src/a.ts', '1', 'Jane');
  commit(dir, 'docs/api.md', 'v1', 'Jane');
  for (const v of ['v2', 'v3', 'v4']) commit(dir, 'docs/api.md', v, 'docs-bot');
  commit(dir, 'gen/out.ts', 'x', 'Jane');
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'main']);
  git(dir, ['checkout', '-qb', 'feature']);
  commit(dir, 'src/a.ts', '2', 'Jane');
  commit(dir, 'docs/api.md', 'by hand', 'Jane');
  commit(dir, 'gen/out.ts', 'y', 'Jane');
  commit(dir, 'src/new.ts', 'n', 'Jane');

  const touched = touchedGeneratedFiles(dir, { base: 'origin/main', generatedPaths: ['gen/**'], botAuthors: ['docs-bot'] });
  assert.deepEqual(touched, [{ file: 'docs/api.md', why: 'bot' }, { file: 'gen/out.ts', why: 'glob' }]);
  assert.deepEqual(touchedGeneratedFiles(dir, { base: 'origin/main' }), [], 'docs-bot unknown, no globs');

  const [f] = generatedFindings(touched, 'origin/main');
  assert.equal(f.severity, 'blocking');
  assert.match(f.suggestion, /git checkout origin\/main -- docs\/api\.md/);
});

test('prompts: generated files off-limits, fixer fixes cheap nits, re-review checks words against code', () => {
  const issue = { identifier: 'ENG-1', title: 't', description: 'd', url: 'u', labels: [], state: 'Todo' };
  const ctx = { projectRel: 'my', reviewPath: '/tmp/r.json', reviewRules: { generatedPaths: ['gen/**'] }, generatedTouched: [{ file: 'docs/api.md', why: 'bot' }] };
  for (const p of [buildReviewPrompt(issue, ctx), buildFixPrompt(issue, ctx)]) {
    assert.match(p, /Generated files are never edited by hand/);
    assert.match(p, /gen\/\*\*/);
    assert.match(p, /already changes generated files: docs\/api\.md/);
  }
  assert.match(buildFixPrompt(issue, ctx), /Fix the "nit" issues too when they are cheap/);
  assert.match(buildFixPrompt(issue, { ...ctx, fixNits: false }), /Leave "nit" issues/);
  const re = buildReReviewPrompt(issue, { ...ctx, fixRound: 1, lastReview: { round: 0, head: 'abcdef1234567', findings: [{ severity: 'nit', file: 'a.ts', problem: 'p' }] } });
  assert.match(re, /Words against code/);
  assert.match(re, /Behaviour the fixes locked in/);
  assert.match(re, /run the unit tests of the files the fixes touched/);
});

test('guard-generated hook: blocks an Edit of a generated file before it happens (exit 2)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { generatedFile } = await import('../dist/lib/generated.js');
  const repo = mkdtempSync(join(tmpdir(), 'im-gen-hook-'));
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'docs', 'api.md'), '1');
  writeFileSync(join(repo, 'src.js'), '1');
  g('add', '.'); g('-c', 'user.name=dev', '-c', 'user.email=d@x', 'commit', '-qm', 'init');
  for (let i = 0; i < 3; i++) { writeFileSync(join(repo, 'docs', 'api.md'), String(i)); g('-c', 'user.name=docs-bot[bot]', '-c', 'user.email=b@x', 'commit', '-qam', `regen ${i}`); }
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.deepEqual(generatedFile(join(repo, 'docs', 'api.md')), { file: 'docs/api.md', why: 'bot' });
  assert.equal(generatedFile(join(repo, 'src.js')), null);
  assert.deepEqual(generatedFile('src.js', { cwd: repo, generatedPaths: ['*.js'] }), { file: 'src.js', why: 'glob' });
  assert.equal(generatedFile(join(repo, 'new', 'dir', 'x.ts')), null, 'a new file in a new dir is fine');
  const { isolatedEnv } = await import('./helpers/isolated-env.mjs');
  const env = isolatedEnv();
  const hook = (file) => spawnSync('node', [join(import.meta.dirname, '..', 'bin', 'issue-miner.js'), 'hook', 'guard-generated'], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: repo }), encoding: 'utf8', env,
  });
  const blocked = hook(join(repo, 'docs', 'api.md'));
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /docs\/api\.md is a generated file/);
  assert.equal(hook(join(repo, 'src.js')).status, 0);
  rmSync(repo, { recursive: true, force: true });
});
