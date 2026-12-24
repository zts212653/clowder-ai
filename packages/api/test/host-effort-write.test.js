import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';

const { awaitHostEffortWrite, HOST_EFFORT_WRITE_DEADLINE_MS } = await import(
  '../dist/domains/cats/services/agents/session-contract/host-effort-write.js'
);

const stalled = () => new Promise(() => {});
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A reply waits for the thread store to confirm a Host-written tier, but only within its own deadline
// and abort signal: a stalled store must not hold the reply, and an operator stop must end it.
test('F262 a credential wait ends as stored, failed, deadline or aborted and never rejects', async () => {
  assert.equal((await awaitHostEffortWrite(Promise.resolve(), undefined)).outcome, 'stored');
  const failure = new Error('redis unavailable');
  assert.deepEqual(await awaitHostEffortWrite(Promise.reject(failure), undefined), {
    outcome: 'failed',
    error: failure,
  });

  const startedAt = Date.now();
  assert.equal((await awaitHostEffortWrite(stalled(), undefined, 20)).outcome, 'deadline');
  assert.ok(Date.now() - startedAt >= 15, 'the deadline ended the wait early');

  const controller = new AbortController();
  const waiting = awaitHostEffortWrite(stalled(), controller.signal, 60_000);
  controller.abort('user_cancel');
  assert.equal((await waiting).outcome, 'aborted');
  assert.equal((await awaitHostEffortWrite(stalled(), controller.signal)).outcome, 'aborted', 'already aborted');
  assert.equal(typeof HOST_EFFORT_WRITE_DEADLINE_MS, 'number');
});

test('F262 a finished wait leaves no abort listener or timer behind and a late rejection is handled', async () => {
  const controller = new AbortController();
  const before = getEventListeners(controller.signal, 'abort').length;
  const result = await awaitHostEffortWrite(Promise.resolve(), controller.signal, 60_000);
  assert.equal(result.outcome, 'stored');
  assert.equal(getEventListeners(controller.signal, 'abort').length, before);

  // The write rejected only after the deadline had ended the wait: still handled, never unhandled.
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const late = Promise.withResolvers();
    await awaitHostEffortWrite(late.promise, undefined, 10);
    late.reject(new Error('late'));
    await tick(20);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});
