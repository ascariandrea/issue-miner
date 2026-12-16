// finishRebase refuses markers the branch adds, not ones already on the base branch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { addedConflictMarker } from '../dist/lib/rebase.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

test('conflict markers: only the ones the branch adds count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'markers-'));
  git(dir, 'init', '-q', '-b', 'main');
  // The base branch already carries stale markers (someone committed them long ago).
  writeFileSync(join(dir, 'CHANGELOG.md'), '# log\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> 9c83b46 (Revert)\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'feature');
  writeFileSync(join(dir, 'app.js'), 'ok\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'clean change');
  assert.equal(addedConflictMarker(dir, 'main'), null);

  writeFileSync(join(dir, 'app.js'), 'ok\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'bad resolution');
  assert.equal(addedConflictMarker(dir, 'main'), 'app.js: <<<<<<< HEAD');
  rmSync(dir, { recursive: true, force: true });
});
