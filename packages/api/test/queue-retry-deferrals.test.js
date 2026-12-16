import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { QueueRetryDeferrals, queueRetryReason } = await import(
  '../dist/domains/cats/services/agents/invocation/queue-retry-deferrals.js'
);

function waitFor(predicate, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - startedAt >= timeoutMs) return reject(new Error('timed out waiting for the retry wait'));
      setTimeout(poll, 5);
    };
    poll();
  });
}

describe('QueueRetryDeferrals', () => {
  it('classifies deterministic environment failures as permanent and transient errors as backend work', () => {
    assert.equal(
      queueRetryReason(new Error('Persistent capabilities source is missing or unreadable')),
      'permanent_failure',
    );
    assert.equal(
      queueRetryReason(new Error("EACCES: permission denied, open 'capabilities.json'")),
      'permanent_failure',
    );
    assert.equal(queueRetryReason(new Error('Unknown cat ID: retired-member')), 'permanent_failure');
    assert.equal(
      queueRetryReason(
        new Error(
          'Default workspace must be outside the disposable runtime directory. Set CAT_CAFE_WORKSPACE_ROOT to an existing folder outside CAT_CAFE_RUNTIME_ROOT.',
        ),
      ),
      'permanent_failure',
      'a configured workspace under the runtime root is deterministic and must not be retried as delivery',
    );
    assert.equal(queueRetryReason(new Error('preflight_timeout: provider admission')), 'preflight_timeout');
    assert.equal(queueRetryReason(new Error('ECONNRESET while streaming')), 'backend_failure');
  });

  it('never schedules a wait for a permanent failure', () => {
    const deferrals = new QueueRetryDeferrals(() => {});
    try {
      assert.equal(deferrals.defer('thread-1', 'permanent', undefined, 'permanent_failure'), undefined);
      assert.equal(deferrals.isDeferred('permanent'), false);
      assert.equal(deferrals.retryAt('permanent'), undefined);
    } finally {
      deferrals.forget('permanent');
    }
  });

  it('keeps preflight timeouts within a minute and stops after the bounded attempts', () => {
    const now = 1_000;
    const deferrals = new QueueRetryDeferrals(
      () => {},
      {},
      () => now,
    );
    try {
      // The retry budget is two automatic waits by default.
      const scheduled = [0, 1, 2, 3].map(() => {
        const until = deferrals.defer('thread-1', 'bounded-preflight', undefined, 'preflight_timeout');
        return until === undefined ? undefined : until - now;
      });
      assert.deepEqual(scheduled, [10_000, 20_000, undefined, undefined]);
      assert.equal(deferrals.isDeferred('bounded-preflight'), false);
    } finally {
      deferrals.forget('preflight');
      deferrals.forget('bounded-preflight');
    }
  });

  it('bounds a transient backend failure instead of doubling to an hourly replay', () => {
    const now = 1_000;
    const deferrals = new QueueRetryDeferrals(
      () => {},
      { maxRetryAttempts: 3 },
      () => now,
    );
    try {
      const scheduled = [0, 1, 2, 3, 4].map(() => {
        const until = deferrals.defer('thread-1', 'backend');
        return until === undefined ? undefined : until - now;
      });
      assert.deepEqual(scheduled, [10_000, 20_000, 40_000, undefined, undefined]);
      assert.equal(deferrals.attempts('backend'), 3, 'an exhausted entry does not restart its budget');
    } finally {
      deferrals.forget('backend');
    }
  });

  it('doubles the wait with each consecutive failure up to the longest wait', () => {
    const clock = { now: 1_000 };
    const deferrals = new QueueRetryDeferrals(
      () => {},
      { baseDelayMs: 100, maxDelayMs: 350, maxRetryAttempts: 4 },
      () => clock.now,
    );

    const waits = [1, 2, 3, 4].map(() => deferrals.defer('thread-1', 'entry-1') - clock.now);

    assert.deepEqual(waits, [100, 200, 350, 350]);
    deferrals.forget('entry-1');
  });

  it('waits for the target’s own retry time when it is later than the backoff, up to the longest wait', () => {
    const clock = { now: 1_000 };
    const deferrals = new QueueRetryDeferrals(
      () => {},
      { baseDelayMs: 100, maxDelayMs: 1_000 },
      () => clock.now,
    );

    assert.equal(deferrals.defer('thread-1', 'later', clock.now + 600), clock.now + 600);
    assert.equal(deferrals.defer('thread-1', 'earlier', clock.now + 50), clock.now + 100, 'the backoff still applies');
    assert.equal(
      deferrals.defer('thread-1', 'far', clock.now + 60_000),
      clock.now + 1_000,
      'bounded by the longest wait',
    );
    assert.equal(deferrals.defer('thread-1', 'unknown', Number.POSITIVE_INFINITY), clock.now + 100);
    for (const entryId of ['later', 'earlier', 'far', 'unknown']) deferrals.forget(entryId);
  });

  it('holds the entry until its wait ends, then drains its thread', async () => {
    const drained = [];
    const deferrals = new QueueRetryDeferrals((threadId) => drained.push(threadId), { baseDelayMs: 30 });

    assert.notEqual(deferrals.defer('thread-1', 'entry-1'), undefined);
    assert.equal(deferrals.isDeferred('entry-1'), true);
    assert.equal(deferrals.isDeferred('entry-2'), false);

    await waitFor(() => drained.length === 1);
    assert.deepEqual(drained, ['thread-1']);
    assert.equal(deferrals.isDeferred('entry-1'), false);
  });

  it('forgets a handed-off entry: no drain fires and its next failure starts from the shortest wait', async () => {
    const clock = { now: 1_000 };
    const drained = [];
    const deferrals = new QueueRetryDeferrals(
      (threadId) => drained.push(threadId),
      { baseDelayMs: 30, maxDelayMs: 1_000 },
      () => clock.now,
    );
    deferrals.defer('thread-1', 'entry-1');
    deferrals.defer('thread-1', 'entry-1');

    deferrals.forget('entry-1');

    assert.equal(deferrals.isDeferred('entry-1'), false);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.deepEqual(drained, []);
    assert.equal(deferrals.defer('thread-1', 'entry-1') - clock.now, 30);
    deferrals.forget('entry-1');
  });
});
