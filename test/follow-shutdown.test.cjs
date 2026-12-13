'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { flushFollowersBeforeDispose } = require('../application/follow-shutdown');

test('flush waits for every follower and disposes the shared pipeline once', async () => {
  const calls = [];
  const followers = [
    { async flushAndDispose() { calls.push('a'); return { pending: 2, stalled: false }; } },
    { async flushAndDispose() { calls.push('b'); return { pending: 0, stalled: false }; } },
    { flushAndDispose: 'not-a-function' },
  ];
  let disposed = 0;
  const result = await flushFollowersBeforeDispose({ followers, pipeline: { dispose() { disposed += 1; } }, timeoutMs: 100 });
  assert.deepEqual(calls.sort(), ['a', 'b']);
  assert.equal(disposed, 1);
  assert.equal(result.pending, 2);
  assert.equal(result.failed, 0);
});

test('a rejected follower is disposed and counted without blocking others', async () => {
  let disposed = 0;
  const result = await flushFollowersBeforeDispose({
    followers: [{ async flushAndDispose() { throw new Error('boom'); }, dispose() { disposed += 1; } }],
    timeoutMs: 100,
  });
  assert.equal(disposed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.pending, 1);
});
