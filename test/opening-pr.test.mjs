// Bugs reported from a live run (ENG-1365 / ENG-1435): the PR the opening-pr
// session just opened was missed, a stale labelMap entry blocked routing, and
// the PR ignored the repo's own PR conventions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workspace = mkdtempSync(join(tmpdir(), 'la-workspace-'));
process.env.ISSUE_MINER_WORKSPACE_ROOT = workspace;
process.env.ISSUE_MINER_STATE_DIR ??= join(workspace, '.state');
mkdirSync(join(workspace, 'my', 'api'), { recursive: true });
mkdirSync(join(workspace, 'my', '.git'));
mkdirSync(join(workspace, 'my', '.claude', 'skills', 'api-pr-review'), { recursive: true });
writeFileSync(join(workspace, 'my', '.claude', 'skills', 'api-pr-review', 'SKILL.md'), '');
mkdirSync(join(workspace, 'my', '.claude', 'skills', 'wr-pr'), { recursive: true });
writeFileSync(join(workspace, 'my', '.claude', 'skills', 'wr-pr', 'SKILL.md'), '');
mkdirSync(join(workspace, 'payments', '.git'), { recursive: true });

const { prUrlsIn } = await import('../dist/lib/gh.js');
const { sessionResultText } = await import('../dist/lib/session-log.js');
const { routeIssue } = await import('../dist/lib/router.js');
const { findRepoPrSkill } = await import('../dist/lib/stages.js');
const { buildOpeningPrPrompt } = await import('../dist/lib/prompt.js');

test('the PR URL comes from the session result, last mention first', () => {
  const log = join(workspace, 'session.log');
  writeFileSync(log, [
    '{"type":"system"}',
    JSON.stringify({ type: 'result', result: 'Rebased on https://github.com/acme/my/pull/700.\nPR open: https://github.com/acme/my/pull/754' }),
    '[on-exit] plain text from the wrapper',
  ].join('\n'));
  assert.deepEqual(prUrlsIn(sessionResultText(log)), ['https://github.com/acme/my/pull/754', 'https://github.com/acme/my/pull/700']);
  assert.equal(sessionResultText(join(workspace, 'missing.log')), null);
});

test('a label mapped to a missing dir is skipped, the next label routes', () => {
  const cfg = { labelMap: { myacme: 'myacme', my: 'my' }, fallbackDir: null };
  assert.equal(routeIssue({ labels: ['MyAcme', 'my'] }, cfg)?.rel, 'my');
  assert.equal(routeIssue({ labels: ['MyAcme'] }, cfg), null);
});

test('opening-pr uses the repo PR skill unattended and --body-file', () => {
  assert.equal(findRepoPrSkill(join(workspace, 'my', 'api')), 'wr-pr');
  assert.equal(findRepoPrSkill(join(workspace, 'payments')), null);
  const issue = { identifier: 'ENG-1365', title: 't', description: 'd', url: 'u', labels: [], state: 'Todo' };
  const withSkill = buildOpeningPrPrompt(issue, { projectRel: 'my', prSkill: 'wr-pr' });
  assert.match(withSkill, /run \/wr-pr \(Skill tool\)/);
  assert.match(withSkill, /skip every step where it shows the title\/body for approval/);
  const without = buildOpeningPrPrompt(issue, { projectRel: 'payments' });
  assert.match(without, /AGENTS\.md \/ CLAUDE\.md/);
  for (const p of [withSkill, without]) {
    assert.match(p, /Fixes ENG-1365/);
    assert.match(p, /--body-file/);
    assert.doesNotMatch(p, /without the Linear id\. Required/);
  }
});
