// A PR is an issue's own by its title, head branch or a closing keyword, never a bare mention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prBelongsTo } from '../dist/lib/gh.js';

test('prBelongsTo: title, branch or closing keyword; not a mention in another PR body', () => {
  const id = 'ENG-1234';
  assert.equal(prBelongsTo({ title: 'feat: flights (ENG-1234)', headRefName: 'x', body: '' }, id), true);
  assert.equal(prBelongsTo({ title: 'feat: flights', headRefName: 'feature/eng-1234', body: '' }, id), true);
  assert.equal(prBelongsTo({ title: 'feat: flights', headRefName: 'x', body: 'Fixes ENG-1234' }, id), true);
  assert.equal(prBelongsTo({ title: 'feat: flights', headRefName: 'x', body: 'closes: [ENG-1234](https://linear.app/x)' }, id), true);
  // Another issue's PR mentioning this one in prose.
  assert.equal(prBelongsTo({
    title: 'feat(api): save the checkout address (ENG-2205)',
    headRefName: 'feature/eng-2205',
    body: 'the web app still uses the old flow until it switches (ENG-825, ENG-1234)',
  }, id), false);
  // A longer ID with the same prefix is another issue.
  assert.equal(prBelongsTo({ title: 'ENG-12340 thing', headRefName: 'feature/eng-12340', body: 'Fixes ENG-12340' }, id), false);
});
