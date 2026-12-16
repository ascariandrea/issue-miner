// One GitHub call per watch tick: every tracked PR fetched in one GraphQL query, stored in the
// shape `gh pr view --json` gives, read by findPrForIssue; a failed query falls back per PR.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prBatchQuery, ghShapeFromGraphql, primePrCache, clearPrCache } from '../dist/lib/gh.js';

const node = {
  url: 'https://github.com/acme/api/pull/7', state: 'OPEN', isDraft: true, headRefName: 'feature/eng-1', headRefOid: 'abc',
  baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', title: 't', body: 'Fixes ENG-1', reviewDecision: '',
  labels: { nodes: [{ name: 'agent:merge' }] },
  comments: { nodes: [{ author: { login: 'ann' }, body: '/approved', createdAt: '2026-01-01T10:00:00Z' }] },
  reviews: { nodes: [{ author: { login: 'bob' }, body: '', state: 'APPROVED', submittedAt: '2026-01-01T11:00:00Z' }] },
  commits: { nodes: [{ commit: { oid: 'abc', committedDate: '2026-01-01T09:00:00Z', statusCheckRollup: { contexts: { nodes: [
    { __typename: 'CheckRun', name: 'ci / test', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'StatusContext', context: 'deploy', state: 'PENDING' },
  ] } } } }] },
};

test('query: one aliased pullRequest per parseable URL, sharing a fragment', () => {
  const q = prBatchQuery(['https://github.com/acme/api/pull/7', 'not a url', 'https://github.com/acme/web/pull/12']);
  assert.match(q, /p0: repository\(owner: "acme", name: "api"\) \{ pullRequest\(number: 7\) \{ \.\.\.P \} \}/);
  assert.match(q, /p2: repository\(owner: "acme", name: "web"\) \{ pullRequest\(number: 12\)/);
  assert.doesNotMatch(q, /p1:/);
  assert.match(q, /fragment P on PullRequest/);
  assert.equal(prBatchQuery(['nope']), null);
});

test('shape: what gh pr view --json returns (labels, comments, reviews, last commit, checks)', () => {
  const s = ghShapeFromGraphql(node);
  assert.deepEqual(s.labels, [{ name: 'agent:merge' }]);
  assert.equal(s.comments[0].author.login, 'ann');
  assert.equal(s.reviews[0].state, 'APPROVED');
  assert.deepEqual(s.commits, [{ oid: 'abc', committedDate: '2026-01-01T09:00:00Z' }]);
  assert.deepEqual(s.statusCheckRollup, [{ name: 'ci / test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'deploy', state: 'PENDING' }]);
  assert.equal(s.reviewDecision, null, 'empty decision → null, like gh');
});

test('prime: one call for every PR; a failed query caches nothing (lookups fall back)', () => {
  const calls = [];
  const ok = (args) => { calls.push(args); return { status: 0, stdout: JSON.stringify({ data: { p0: { pullRequest: node }, p1: { pullRequest: null } } }) }; };
  assert.equal(primePrCache([node.url, 'https://github.com/acme/api/pull/8', null, node.url], { run: ok }), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'api');
  assert.equal(primePrCache([node.url], { run: () => ({ status: 1, stdout: '', stderr: 'boom' }) }), 0);
  clearPrCache();
});
