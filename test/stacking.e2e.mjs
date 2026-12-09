// Stacked work: ENG-2 is blocked by ENG-1. Once ENG-1's PR is open and passed QA, ENG-2 starts
// on ENG-1's branch and opens its PR against it; when ENG-1's branch moves, ENG-2 follows; when
// ENG-1 is squash-merged, ENG-2 keeps only its own commits on main and its PR targets main.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor, sh } from './helpers/e2e.mjs';

const git = (dir, ...args) => sh(dir, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
const commit = (dir, file, text, msg, branch) => {
  appendFileSync(join(dir, file), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', msg);
  git(dir, 'push', '-q', 'origin', `HEAD:${branch}`);
};

test('a blocked issue stacks on its blocker\'s QA-checked PR, follows its branch, and moves to main once it merges', async () => {
  const t = setup({ extraQueued: ['ENG-2'], extraConfig: { stacking: { enabled: true }, rebase: { enabled: true } }, extraEnv: { FAKE_QA_VERDICT: 'PASS' } });
  const origin = join(t.root, 'origin.git');
  const lcOf = (id) => JSON.parse(readFileSync(join(t.state, 'lifecycle.json'), 'utf8'))[id];
  const ref = (r) => sh(t.root, 'git', ['--git-dir', origin, 'rev-parse', r]);
  const queue = JSON.parse(readFileSync(join(t.state, 'queue.json'), 'utf8'));
  queue.items.find((i) => i.identifier === 'ENG-2').blockedBy = ['ENG-1'];
  writeFileSync(join(t.state, 'queue.json'), JSON.stringify(queue));

  // ENG-1: PR open, QA passed, with a real change on its branch.
  t.cli('start', 'ENG-1');
  await waitFor(() => (lcOf('ENG-1')?.state === 'pr-open' && lcOf('ENG-1').qa?.verdict === 'PASS' ? true : null), 60_000, 'ENG-1 pr-open');
  const wt1 = lcOf('ENG-1').worktreePath;
  commit(wt1, 'api/index.js', 'export const blocker = 1;\n', 'feat: blocker', 'feature/eng-1');
  assert.match(t.cli('list'), /ENG-2[\s\S]*stacks on ENG-1 \(pr-open, QA PASS\)/);

  // ENG-2 starts on ENG-1's branch.
  t.cli('start', 'ENG-2');
  await waitFor(() => (lcOf('ENG-2')?.state === 'pr-open' && lcOf('ENG-2').qa?.verdict === 'PASS' ? true : null), 60_000, 'ENG-2 pr-open');
  let lc2 = lcOf('ENG-2');
  assert.equal(lc2.stackOn[0].id, 'ENG-1');
  assert.equal(lc2.stackOn[0].sameRepo, true);
  assert.equal(lc2.stackOn[0].branch, 'feature/eng-1');
  assert.equal(lc2.stackOn[0].head, ref('refs/heads/feature/eng-1'));
  assert.match(readFileSync(join(lc2.worktreePath, 'api', 'index.js'), 'utf8'), /blocker = 1/, 'ENG-1\'s change is in ENG-2\'s worktree');
  const prompts = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8').split('=====');
  const eng2 = prompts.filter((p) => p.includes('Linear issue ENG-2'));
  assert.match(eng2.find((p) => p.includes('STAGE: OPEN PR')), /gh pr create --base feature\/eng-1/);
  assert.match(eng2.find((p) => p.includes('STAGE: OPEN PR')), /Stacked on https:\/\/github\.com\/acme\/demo\/pull\/1 \(ENG-1\): merge that one first/);
  assert.match(eng2.find((p) => p.includes('STAGE: REVIEW')), /diff origin\/feature\/eng-1\.\.\.HEAD/);
  assert.match(eng2.find((p) => p.includes('STAGE: CODING')), /STACKED: this branch starts from `feature\/eng-1`/);
  const wt2 = lc2.worktreePath;
  commit(wt2, 'api/stacked.js', 'export const stacked = 1;\n', 'feat: stacked', 'feature/eng-2');

  // ENG-1's branch moves (a review fix): ENG-2 follows it.
  commit(wt1, 'api/fix.js', 'export const fix = 1;\n', 'fix: review', 'feature/eng-1');
  t.cli('rebase', 'ENG-2');
  lc2 = lcOf('ENG-2');
  assert.equal(lc2.stackOn[0].head, ref('refs/heads/feature/eng-1'));
  assert.equal(sh(t.root, 'git', ['--git-dir', origin, 'merge-base', 'refs/heads/feature/eng-1', 'refs/heads/feature/eng-2']), ref('refs/heads/feature/eng-1'));

  // ENG-1 squash-merged on main: ENG-2 keeps its own commit only, on main, and targets main.
  git(t.demo, 'checkout', '-q', 'main');
  git(t.demo, 'fetch', '-q', 'origin');
  git(t.demo, 'merge', '--squash', '-q', 'origin/feature/eng-1');
  git(t.demo, 'commit', '-qm', 'feat: blocker (#1)');
  git(t.demo, 'push', '-q', 'origin', 'main');
  t.cli('advance', 'ENG-1', 'merged');
  t.cli('rebase', 'ENG-2');
  lc2 = lcOf('ENG-2');
  assert.equal(lc2.stackOn[0].merged, true);
  const own = sh(t.root, 'git', ['--git-dir', origin, 'log', '--format=%s', 'refs/heads/main..refs/heads/feature/eng-2']).split('\n');
  assert.deepEqual(own, ['feat: stacked'], 'only ENG-2\'s own commit on top of main');
  assert.match(readFileSync(join(t.root, 'gh-edit'), 'utf8'), /pr edit https:\/\/github\.com\/acme\/demo\/pull\/2 --base main/);
  assert.ok(existsSync(join(t.root, 'pr-2-base')));
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
