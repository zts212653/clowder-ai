import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  assertRedisIsolationOrThrow,
  cleanupPrefixedRedisKeys,
  redisIsolationSkipReason,
} from '../helpers/redis-test-helpers.js';

const REDIS_URL = process.env.REDIS_URL;
const KEY_PATTERNS = [
  'dispatch-proposal:*',
  'dispatch-proposal-user-pending:*',
  'dispatch-proposal-user-settled:*',
  'dispatch-proposal-clientmsg:*',
  'dispatch-proposal-lineage:*',
  'dispatch-proposal-canonical-admission:*',
  'dispatch-proposal-canonical-admission-rebuild-completed-at',
];

describe('Wave 2 recovery redis contract', { skip: redisIsolationSkipReason(REDIS_URL) }, () => {
  let redis;
  let connected = false;
  let RedisDispatchProposalStore;

  before(async () => {
    assertRedisIsolationOrThrow(REDIS_URL, 'Wave 2 origin recovery redis contract');
    const [{ createRedisClient }, dispatchStoreModule] = await Promise.all([
      import('@cat-cafe/shared/utils'),
      import('../../dist/domains/approval-hub/stores/redis/RedisDispatchProposalStore.js'),
    ]);
    RedisDispatchProposalStore = dispatchStoreModule.RedisDispatchProposalStore;
    redis = createRedisClient({ url: REDIS_URL });
    try {
      await redis.ping();
      connected = true;
    } catch {
      await redis.quit().catch(() => {});
    }
  });

  after(async () => {
    if (!connected) return;
    await cleanupPrefixedRedisKeys(redis, KEY_PATTERNS);
    await redis.quit();
  });

  beforeEach(async (t) => {
    if (!connected) return t.skip('Redis not connected');
    await cleanupPrefixedRedisKeys(redis, KEY_PATTERNS);
  });

  it('round-trips F193 approvalOriginRef across Redis persistence', async () => {
    const store = new RedisDispatchProposalStore(redis);
    const { proposal } = await store.create({
      proposalId: 'dp-origin-redis',
      sourceThreadId: 'thread-source',
      targetThreadId: 'thread-target',
      senderCatId: 'opus',
      ownerUserId: 'user-1',
      content: 'Keep the first dispatch origin',
      targetCats: ['sonnet'],
      clientMessageId: 'dispatch-origin-redis',
      createdAt: Date.now(),
      approvalOriginRef: { kind: 'message', threadId: 'thread-source', messageId: 'msg-origin-a' },
    });

    const fresh = await new RedisDispatchProposalStore(redis).get(proposal.proposalId);
    assert.deepEqual(fresh?.approvalOriginRef, {
      kind: 'message',
      threadId: 'thread-source',
      messageId: 'msg-origin-a',
    });
  });
});
