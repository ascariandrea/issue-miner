// A coding session that changed nothing must not be reviewed or opened as a PR:
// branchChanges counts commits past the base plus uncommitted work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

process.env.ISSUE_MINER_STATE_DIR = mkdtempSync(join(tmpdir(), 'im-bc-state-'));
const { branchChanges } = await import('../dist/lib/on-exit.js');

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test('branchChanges: 0 with nothing done, counts commits and dirty files, null outside git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-bc-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'switch', '-q', '-c', 'feature/eng-1');
  assert.equal(branchChanges(dir, 'main'), 0);
  writeFileSync(join(dir, 'a.txt'), 'x');
  assert.equal(branchChanges(dir, 'main'), 1, 'uncommitted work counts');
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work');
  assert.equal(branchChanges(dir, 'main'), 1);
  assert.equal(branchChanges(dir, 'origin/nope'), null, 'unknown base: cannot tell');
  assert.equal(branchChanges(mkdtempSync(join(tmpdir(), 'im-bc-nogit-')), 'main'), null);
});
