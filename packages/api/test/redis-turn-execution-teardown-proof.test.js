import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Redis from 'ioredis';
import { RedisTurnExecutionStore } from '../dist/domains/cats/services/stores/redis/RedisTurnExecutionStore.js';
import { assertRedisIsolationOrThrow, redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

const url = process.env.REDIS_URL;
const skip = redisIsolationSkipReason(url);
const input = (invocationId) => ({
  invocationId,
  parentInvocationId: 'proof-parent',
  threadId: 'proof-thread',
  userId: 'proof-user',
  catId: 'codex',
  executionKind: 'ordinary',
  startedAt: 0,
  providerLifecycleTracked: true,
});
function client(t) {
  assertRedisIsolationOrThrow(url, 'provider-teardown-proof');
  const redis = new Redis(url, { keyPrefix: `teardown-proof:${randomUUID()}:`, maxRetriesPerRequest: 1 });
  // Every run keeps its own keys; test shutdown saves the isolated instance.
  t.after(() => redis.quit());
  return redis;
}

for (const status of ['succeeded', 'failed', 'canceled', 'interrupted'])
  test(`Redis separates Host ${status} from physical provider teardown`, { skip }, async (t) => {
    const redis = client(t);
    const store = new RedisTurnExecutionStore(redis);
    await store.createRunning(input('unknown'));
    await store.markProviderStarted('unknown', 0);
    if (status === 'succeeded') {
      await assert.rejects(
        store.transitionTerminal('unknown', { status, endedAt: 100, terminalReason: 'host_only' }),
        /provider_teardown_unconfirmed/,
      );
    } else {
      assert.equal(
        (await store.transitionTerminal('unknown', { status, endedAt: 100, terminalReason: 'host_only' })).outcome,
        'transitioned',
      );
      assert.equal((await store.get('unknown')).providerTeardownAt, undefined);
    }
    assert.equal((await store.get('unknown')).status, status === 'succeeded' ? 'running' : status);
    assert.deepEqual(await redis.smembers('turnexec:running'), status === 'succeeded' ? ['unknown'] : []);
    await store.recordProviderTeardown('unknown', 0);
    assert.equal(
      (await store.transitionTerminal('unknown', { status, endedAt: 100, terminalReason: 'exact_stop' })).outcome,
      status === 'succeeded' ? 'transitioned' : 'already_terminal',
    );
    assert.equal((await new RedisTurnExecutionStore(redis).get('unknown')).status, status);
  });

test('Redis fences dispatch between the preliminary record read and terminal Lua', { skip }, async (t) => {
  const redis = client(t);
  const owner = new RedisTurnExecutionStore(redis);
  await owner.createRunning(input('dispatch-race'));
  let raced = false;
  const racingRedis = new Proxy(redis, {
    get(target, key) {
      if (key === 'hgetall')
        return async (...args) => {
          const before = await target.hgetall(...args);
          if (!raced) {
            raced = true;
            await owner.markProviderStarted('dispatch-race', 0);
          }
          return before;
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await assert.rejects(
    new RedisTurnExecutionStore(racingRedis).transitionTerminal('dispatch-race', { status: 'succeeded', endedAt: 100 }),
    /provider_teardown_unconfirmed/,
  );
  assert.equal((await owner.get('dispatch-race')).status, 'running');
  assert.deepEqual(await redis.smembers('turnexec:running'), ['dispatch-race']);
});

test(
  'Redis explicit zero proof and existing terminal history remain hydratable and idempotent',
  { skip },
  async (t) => {
    const redis = client(t);
    const store = new RedisTurnExecutionStore(redis);
    await store.createRunning(input('proof'));
    await store.markProviderStarted('proof', 0);
    assert.equal(
      (await store.transitionTerminal('proof', { status: 'succeeded', endedAt: 100, providerTeardownAt: 0 })).outcome,
      'transitioned',
    );
    assert.equal((await store.get('proof')).providerTeardownAt, 0);
    await store.createRunning(input('history'));
    await store.markProviderStarted('history', 0);
    await redis.hset(
      'turnexec:record:history',
      'status',
      'failed',
      'endedAt',
      '100',
      'terminalReason',
      'legacy_failure',
    );
    assert.equal((await store.get('history')).providerTeardownAt, undefined);
    assert.equal(
      (await store.transitionTerminal('history', { status: 'succeeded', endedAt: 101 })).outcome,
      'already_terminal',
    );
    assert.equal((await store.get('history')).status, 'failed');
  },
);

test('Redis honors a Stop recorded between the success read and terminal Lua', { skip }, async (t) => {
  const redis = client(t);
  const owner = new RedisTurnExecutionStore(redis);
  const id = 'success-stop-race';
  await owner.createRunning(input(id));
  await owner.markProviderStarted(id, 10);
  let terminalWrite = true;
  const racingRedis = new Proxy(redis, {
    get(target, key) {
      if (key === 'eval')
        return async (...args) => {
          if (terminalWrite) {
            terminalWrite = false;
            assert.equal(await owner.recordUserStopRequested(id, 25), true);
          }
          return target.eval(...args);
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const result = await new RedisTurnExecutionStore(racingRedis).transitionTerminal(id, {
    status: 'succeeded',
    endedAt: 24,
    providerTeardownAt: 24,
    respectRecordedUserStop: true,
  });
  assert.equal(result.outcome, 'transitioned');
  assert.equal(result.record.status, 'canceled');
  assert.equal(result.record.terminalReason, 'user_cancel');
  assert.equal(result.record.endedAt, 25);
  assert.equal(result.record.providerTeardownAt, 24);
  assert.deepEqual(await owner.listOwedContinuations(), []);

  const completed = 'success-before-stop';
  await owner.createRunning(input(completed));
  await owner.markProviderStarted(completed, 30);
  const outcome = await owner.transitionTerminal(completed, {
    status: 'succeeded',
    endedAt: 31,
    providerTeardownAt: 31,
    respectRecordedUserStop: true,
  });
  assert.equal(outcome.record.status, 'succeeded');
  assert.equal(await owner.recordUserStopRequested(completed, 32), false);
});
