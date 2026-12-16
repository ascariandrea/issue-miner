import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isConnectError, networkCause, withNetworkRetry } from '../dist/lib/linear.js';

// The shape the Linear SDK throws for a Node `fetch failed`: LinearError with the TypeError in .raw.
const fetchFailed = (code) => Object.assign(new Error('Fetch failed'), {
  raw: Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([Object.assign(new Error('x'), { code })]), { code }) }),
});

test('connect failures are recognised through the SDK wrapper', () => {
  assert.equal(networkCause(fetchFailed('ETIMEDOUT')), 'ETIMEDOUT');
  assert.ok(isConnectError(fetchFailed('EHOSTUNREACH')));
  assert.ok(!isConnectError(new Error('Entity not found')));
});

test('withNetworkRetry retries connect failures, not other errors', async () => {
  let calls = 0;
  const ok = await withNetworkRetry(async () => { if (++calls < 3) throw fetchFailed('ETIMEDOUT'); return 'done'; }, [1, 1]);
  assert.equal(ok, 'done');
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(withNetworkRetry(async () => { calls++; throw new Error('Forbidden'); }, [1, 1]), /Forbidden/);
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(withNetworkRetry(async () => { calls++; throw fetchFailed('ETIMEDOUT'); }, [1, 1]), /Fetch failed/);
  assert.equal(calls, 3);
});
