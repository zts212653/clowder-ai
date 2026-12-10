import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readBeforeSearchCutoff } from '../dist/domains/memory/message-search-lifetime.js';
import { redisSelectedSourceReadFence } from '../dist/domains/memory/message-selected-read-fence.js';
import { human, selectedSourceRedisFixture } from './helpers/message-selected-source-redis-fixture.js';

const clients = async (redis) =>
  new Set(
    (await redis.client('LIST'))
      .trim()
      .split('\n')
      .map((line) => line.match(/^id=(\d+)/)?.[1]),
  );

async function assertWitnessReleased(redis, baseline, socket) {
  assert.equal(socket.destroyed, true, 'dispose the local witness without waiting for downstream I/O');
  // CLIENT LIST uses another connection. Redis may answer it before processing this socket's close.
  const deadline = performance.now() + 500;
  let remaining = [...(await clients(redis))].filter((id) => !baseline.has(id));
  while (remaining.length && performance.now() < deadline) {
    await delay(10);
    remaining = [...(await clients(redis))].filter((id) => !baseline.has(id));
  }
  assert.deepEqual(remaining, [], 'Redis releases the witness while downstream I/O is still stalled');
}

for (const operation of ['read', 'prepare', 'fence'])
  for (const stop of ['deadline', 'abort'])
    test(`${operation} releases its witness on ${stop} before stalled downstream I/O returns`, async (t) => {
      const f = await selectedSourceRedisFixture();
      let release = () => {};
      let finished = Promise.resolve();
      try {
        const response = f.store.response(f.store.get(f.prepared.publicationRef));
        const baseline = await clients(f.redis);
        const duplicate = t.mock.method(f.redis, 'duplicate');
        let markStarted;
        const started = new Promise((resolve) => {
          markStarted = resolve;
        });
        const stalled = new Promise((resolve) => {
          release = resolve;
        });
        const stall = (read) => {
          markStarted();
          const pending = stalled.then(read);
          finished = pending.then(
            () => undefined,
            () => undefined,
          );
          return pending;
        };
        const list = f.threads.list.bind(f.threads);
        let calls = 0;
        f.threads.list = (...args) => {
          // A new selection's first publisher/origin admissions have no owned
          // witness; pause the list call inside its final shared witness.
          if (operation === 'prepare' && ++calls < 3) return list(...args);
          return stall(() => list(...args));
        };
        const controller = new AbortController();
        const deadlineAt = Date.now() + 1600;
        let pending;
        if (operation === 'read') pending = f.search.readAnswerSnapshot(response, human, controller.signal, deadlineAt);
        if (operation === 'prepare')
          pending = f.search.selectAnswer('上线', f.request.selections, 'codex61-sol', human, {
            signal: controller.signal,
            deadlineAt,
          });
        if (operation === 'fence')
          pending = readBeforeSearchCutoff(
            (lifetime) =>
              redisSelectedSourceReadFence(f.redis)(
                [{ threadId: f.sourceThread.id, messageId: f.source.id }],
                'owner',
                () =>
                  stall(() => {
                    throw new Error('late downstream rejection');
                  }),
                lifetime,
              ),
            deadlineAt - 250,
            { signal: controller.signal, deadlineAt },
          );
        const observed = pending.then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
        await started;
        const socket = duplicate.mock.calls.at(-1)?.result?.stream;
        assert.ok(socket && !socket.destroyed);
        assert.equal(
          [...(await clients(f.redis))].filter((id) => !baseline.has(id)).length,
          1,
          'pause inside the owned witness',
        );
        if (stop === 'abort') controller.abort(new DOMException('User cancelled', 'AbortError'));
        const outcome = await observed;
        if (operation === 'fence' && stop === 'deadline') {
          // The outer soft cutoff may stop waiting, or the bounded inner read
          // may report its own timeout first. Neither can return a safe value.
          assert.ok(outcome.value?.completed === false || outcome.error?.name === 'TimeoutError');
        } else assert.equal(outcome.error?.name, stop === 'deadline' ? 'TimeoutError' : 'AbortError');
        await assertWitnessReleased(f.redis, baseline, socket);
        release();
        await finished;
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(
          [...(await clients(f.redis))].filter((id) => !baseline.has(id)),
          [],
          'a late value/rejection cannot recreate the witness',
        );
      } finally {
        release();
        await finished;
        await f.close();
      }
    });

test('a witness that reaches its own deadline reports timeout rather than an authority conflict', async (t) => {
  const f = await selectedSourceRedisFixture();
  let release = () => {};
  let pending;
  try {
    const baseline = await clients(f.redis);
    const duplicate = t.mock.method(f.redis, 'duplicate');
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const stalled = new Promise((resolve) => {
      release = resolve;
    });
    // The witness owns an independent deadline even without an outer waiter.
    pending = redisSelectedSourceReadFence(f.redis)(
      [{ threadId: f.sourceThread.id, messageId: f.source.id }],
      'owner',
      async () => {
        markStarted();
        await stalled;
        return 'late old row';
      },
      { deadlineAt: Date.now() + 250 },
    );
    const observed = pending.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await started;
    const socket = duplicate.mock.calls.at(-1)?.result?.stream;
    assert.ok(socket && !socket.destroyed);
    const outcome = await observed;
    assert.equal(outcome.error?.name, 'TimeoutError');
    await assertWitnessReleased(f.redis, baseline, socket);
  } finally {
    release();
    await pending?.catch(() => {});
    await f.close();
  }
});
