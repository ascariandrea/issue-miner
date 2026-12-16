// Cleanup after an issue is finished: worktree removed (uncommitted changes stashed), merged
// local branch deleted, a branch with work the PR lacks kept, closed issues keep their branch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupIssue, branchMerged, sweepEmptyDirs } from '../dist/lib/cleanup.js';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: ENV });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(dir, file, text) {
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', `${file}=${text}`);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A repo with origin/main, and a worktree per issue at <root>/<ID>/repo on feature/<id>. */
function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'im-clean-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', '1');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const root = join(tmp, 'worktrees');
  const issue = (id, state) => {
    const path = join(root, id, 'repo');
    mkdirSync(join(root, id), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', `feature/${id.toLowerCase()}`, path, 'main');
    return { identifier: id, state, repoTop: repo, worktreePath: path, branch: `feature/${id.toLowerCase()}` };
  };
  return { repo, root, issue };
}

test('merged: dirty worktree stashed and removed, squash-merged branch deleted', (t) => {
  const { repo, root, issue } = setup(t);
  const lc = issue('ENG-1', 'merged');
  commit(lc.worktreePath, 'b.txt', 'feature');
  writeFileSync(join(lc.worktreePath, 'scratch.txt'), 'left behind');
  // Squash merge on main: same content, different commit.
  commit(repo, 'b.txt', 'feature');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');

  const res = cleanupIssue('ENG-1', lc, { root });
  assert.deepEqual(res.kept, []);
  assert.equal(existsSync(lc.worktreePath), false);
  assert.equal(existsSync(join(root, 'ENG-1')), false, 'empty issue dir removed');
  assert.match(git(repo, 'stash', 'list'), /issue-miner ENG-1 leftovers/);
  assert.equal(spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/feature/eng-1']).status, 1, 'branch deleted');
  assert.ok(res.actions.some((a) => /stashed/.test(a)));
});

test('merged: a branch with work the PR does not have is kept; PR head ahead of it is fine', (t) => {
  const { repo, root, issue } = setup(t);
  const lc = issue('ENG-2', 'released');
  const pushed = commit(lc.worktreePath, 'b.txt', 'pr');
  commit(lc.worktreePath, 'c.txt', 'never pushed');
  const res = cleanupIssue('ENG-2', lc, { root, prHead: () => pushed });
  assert.match(res.kept.join(), /feature\/eng-2: has commits that are not in the merged PR/);

  // Local branch behind the PR's head (someone pushed after this checkout): safe.
  git(repo, 'branch', '-q', 'feature/eng-3', pushed);
  git(repo, 'branch', '-q', 'pr-head', pushed);
  const ahead = (() => { git(repo, 'checkout', '-q', 'pr-head'); const sha = commit(repo, 'd.txt', 'review fix'); git(repo, 'checkout', '-q', 'main'); return sha; })();
  assert.equal(branchMerged(repo, 'feature/eng-3', ahead).merged, true);
});

test('closed / aborted: worktree goes, branch stays; unfinished issues are left alone; dry run touches nothing', (t) => {
  const { repo, root, issue } = setup(t);
  const closed = issue('ENG-4', 'closed');
  commit(closed.worktreePath, 'b.txt', 'unmerged work');
  const dry = cleanupIssue('ENG-4', closed, { root, dryRun: true });
  assert.match(dry.actions.join(), /would remove worktree/);
  assert.equal(existsSync(closed.worktreePath), true);
  cleanupIssue('ENG-4', closed, { root });
  assert.equal(existsSync(closed.worktreePath), false);
  assert.equal(git(repo, 'rev-parse', '--verify', 'refs/heads/feature/eng-4').length, 40, 'branch kept');

  const open = issue('ENG-5', 'pr-open');
  const res = cleanupIssue('ENG-5', open, { root });
  assert.equal(res.actions.length, 0);
  assert.equal(existsSync(open.worktreePath), true);

  mkdirSync(join(root, 'ENG-OLD'));
  assert.deepEqual(sweepEmptyDirs(root), ['ENG-OLD']);
});
