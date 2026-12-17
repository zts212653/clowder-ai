import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { canonicalTestMessageInput } from './helpers/message-from-fixtures.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const fixture = ownedRedisFixture('handled-mention-batches', { windowsTcp: true });

test('handled history preserves results and owner checks within a bounded Redis read budget', async () => {
  const redis = fixture.client('handled-read:');
  await redis.connect();
  const messages = new RedisMessageStore(redis);
  const request = {
    userId: 'owner-a',
    catId: 'codex',
    threadId: 'thread',
    content: '@co-creator\nPlease review this update.',
    mentions: [],
    mentionsUser: true,
    timestamp: 1000,
  };
  const expected = [];
  for (let index = 0; index < 300; index++) {
    const threadId = `history-${index}`;
    const row = await messages.append(canonicalTestMessageInput({ ...request, threadId, timestamp: 1000 + index * 2 }));
    await messages.append(
      canonicalTestMessageInput({
        ...request,
        threadId,
        catId: null,
        mentionsUser: false,
        timestamp: 1001 + index * 2,
      }),
    );
    expected.push(row.id);
  }
  const foreign = await messages.append(
    canonicalTestMessageInput({ ...request, userId: 'owner-b', threadId: 'foreign', timestamp: 2000 }),
  );
  // A stale/corrupt index entry must not disclose another owner's row or invent a missing message.
  await redis.hset('msg:user-requests:handled:owner-a', foreign.id, 'foreign', 'missing-message', 'missing');

  const hgetall = redis.hgetall;
  const pipeline = redis.pipeline;
  let directReads = 0;
  let batchPending = false;
  const batchSizes = [];
  redis.hgetall = function (...args) {
    directReads++;
    return hgetall.apply(this, args);
  };
  redis.pipeline = function (...args) {
    const batch = pipeline.apply(this, args);
    const execute = batch.exec;
    batch.exec = function (...execArgs) {
      assert.equal(batchPending, false, 'finish the previous pipeline before issuing another');
      batchPending = true;
      batchSizes.push(this.length);
      return execute.apply(this, execArgs).finally(() => {
        batchPending = false;
      });
    };
    return batch;
  };
  let listed;
  try {
    listed = await messages.listHandledUserMentions('owner-a');
  } finally {
    redis.hgetall = hgetall;
    redis.pipeline = pipeline;
  }
  assert.deepEqual(
    listed.map((message) => message.id),
    expected.sort((left, right) => right.localeCompare(left)),
  );
  assert.equal(directReads, 1, 'only the handled-history hash itself is read outside a pipeline');
  assert.equal(
    batchSizes.reduce((sum, count) => sum + count, 0),
    302,
  );
  assert.ok(batchSizes.length > 1 && batchSizes.every((count) => count <= 256), 'bound each pipeline batch');
});
