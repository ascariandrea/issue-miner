// An open PR that conflicts with main: issue-miner rebases it (plain rebase when git manages,
// a pr-rebasing session for real conflicts) and pushes it itself with --force-with-lease.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor, sh } from './helpers/e2e.mjs';

const REBASE = { rebase: { enabled: true } };
const git = (dir, ...args) => sh(dir, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);

async function openPr(extraEnv = {}) {
  const t = setup({ extraConfig: REBASE, extraEnv: { FAKE_QA_VERDICT: 'PASS', ...extraEnv } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? true : null), 60_000, 'pr-open');
  // The PR's own change, pushed.
  const wt = t.lifecycle().worktreePath;
  appendFileSync(join(wt, 'api', 'index.js'), 'export const branch = 1;\n');
  git(wt, 'commit', '-qam', 'feat: branch change');
  git(wt, 'push', '-q', 'origin', 'HEAD:feature/eng-1');
  return { t, wt, origin: join(t.root, 'origin.git') };
}

// main moves on in the developer's checkout.
function mainCommit(t, file, text) {
  git(t.demo, 'checkout', '-q', 'main');
  appendFileSync(join(t.demo, file), text);
  git(t.demo, 'add', '.');
  git(t.demo, 'commit', '-qm', `main: ${file}`);
  git(t.demo, 'push', '-q', 'origin', 'main');
}

const onTopOfMain = (origin) => {
  const r = sh(origin, 'git', ['--git-dir', origin, 'merge-base', 'refs/heads/main', 'refs/heads/feature/eng-1']);
  return r === sh(origin, 'git', ['--git-dir', origin, 'rev-parse', 'refs/heads/main']);
};

test('conflicting PR that git can rebase on its own: rebased and pushed, no session', async () => {
  const { t, origin } = await openPr({ FAKE_MERGEABLE: 'CONFLICTING' });
  mainCommit(t, 'api/other.js', 'export const other = 1;\n');
  const before = t.lifecycle().history.length;
  const out = t.cli('rebase', 'ENG-1');
  assert.match(out, /rebased and pushed/);
  assert.ok(onTopOfMain(origin), 'origin branch is on top of main');
  const lc = t.lifecycle();
  assert.equal(lc.state, 'pr-open');
  assert.equal(lc.rebase.how, 'auto');
  assert.equal(lc.history.length, before, 'no stage ran');
  assert.ok(!t.stagesSeen().some((s) => s.includes('REBASE')));
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('real conflicts: a pr-rebasing session resolves them locally, issue-miner pushes', async () => {
  const { t, origin } = await openPr({ FAKE_MERGEABLE: 'CONFLICTING' });
  mainCommit(t, 'api/index.js', 'export const main = 1;\n');
  t.cli('rebase', 'ENG-1');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().rebase?.how === 'session' ? t.lifecycle() : null), 30_000, 'rebased by a session');
  assert.deepEqual(lc.rebase.files, ['api/index.js']);
  assert.ok(onTopOfMain(origin), 'origin branch is on top of main');
  const file = sh(origin, 'git', ['--git-dir', origin, 'show', 'refs/heads/feature/eng-1:api/index.js']);
  assert.match(file, /export const main = 1;[\s\S]*export const branch = 1;|export const branch = 1;[\s\S]*export const main = 1;/);
  const prompt = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8').split('=====').find((p) => p.includes('STAGE: REBASE'));
  assert.match(prompt, /Do NOT push/);
  assert.match(prompt, /conflicts between this PR and `main` \(api\/index\.js\)/);
  // Same head again: not retried.
  assert.doesNotMatch(t.cli('lifecycle'), /pr-rebasing/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('a conflict only a person can settle: flagged, the branch is left as it was', async () => {
  const { t, origin } = await openPr({ FAKE_MERGEABLE: 'CONFLICTING', FAKE_REBASE_CANNOT: '1' });
  const head = sh(origin, 'git', ['--git-dir', origin, 'rev-parse', 'refs/heads/feature/eng-1']);
  mainCommit(t, 'api/index.js', 'export const main = 1;\n');
  t.cli('rebase', 'ENG-1');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().rebase?.failed ? t.lifecycle() : null), 30_000, 'flagged');
  assert.match(lc.attention, /conflicts with main and was not rebased: the cart total moved to a new service/);
  assert.equal(sh(origin, 'git', ['--git-dir', origin, 'rev-parse', 'refs/heads/feature/eng-1']), head);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('uncommitted changes in the worktree (a regenerated file) are stashed, not lost, and the rebase goes on', async () => {
  const { t, wt, origin } = await openPr({ FAKE_MERGEABLE: 'CONFLICTING' });
  mainCommit(t, 'api/other.js', 'export const other = 1;\n');
  writeFileSync(join(wt, 'api', 'index.js'), `${readFileSync(join(wt, 'api', 'index.js'), 'utf8')}// regenerated\n`);
  t.cli('rebase', 'ENG-1');
  const lc = t.lifecycle();
  assert.equal(lc.rebase.how, 'auto');
  assert.deepEqual(lc.rebase.stashed.files, ['api/index.js']);
  assert.ok(onTopOfMain(origin));
  assert.match(sh(wt, 'git', ['stash', 'list']), /issue-miner: uncommitted before rebasing feature\/eng-1 on main/);
  assert.match(sh(wt, 'git', ['stash', 'show', '-p', 'stash@{0}']), /\+\/\/ regenerated/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
