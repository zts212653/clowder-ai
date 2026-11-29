import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createRedisClient } from '@cat-cafe/shared/utils';
import { RedisProfileUpdateProposalStore } from '../dist/domains/cats/services/stores/redis/RedisProfileUpdateProposalStore.js';
import { RedisTasteProposalStore } from '../dist/domains/taste/stores/redis/RedisTasteProposalStore.js';
import { clearAuthTestNamespace, createAuthTestNamespace } from './helpers/redis-auth-namespace.js';
import { assertRedisIsolationOrThrow } from './helpers/redis-test-helpers.js';

const namespace = createAuthTestNamespace('watcher-memory-role');
let redis;
before(async () => {
  assertRedisIsolationOrThrow(process.env.REDIS_URL, 'watcher memory role');
  redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: namespace });
  await redis.ping();
});
after(async () => {
  if (redis) {
    await clearAuthTestNamespace(redis, namespace);
    await redis.quit();
  }
});

test('original Redis stores retain watcher presentation through reconstruction and approval publication', async () => {
  const profiles = new RedisProfileUpdateProposalStore(redis);
  const tastes = new RedisTasteProposalStore(redis);
  const profile = await profiles.create({
    sourceThreadId: 'thread',
    sourceInvocationId: 'watcher-invocation',
    sourceCatId: 'codex62-sol',
    sourceRole: 'watcher',
    targetLayer: 'primer',
    targetPath: 'relationship/maine-coon-primer.md',
    beforeContent: '',
    baseContentHash: createHash('sha256').update('').digest('hex'),
    afterContent: 'Short replies',
    rationale: 'An owner correction',
    signalProvenance: { kind: 'cat-declared', sourceThreadId: 'thread', sourceMessageId: 'original' },
    createdBy: 'alice',
  });
  const taste = await tastes.create({
    userId: 'alice',
    catId: 'codex62-sol',
    sourceRole: 'watcher',
    threadId: 'thread',
    sourceMessageId: 'original',
    scene: 'An owner correction',
    quote: 'Short replies',
    tags: ['clarity'],
    dimension: 'authentic-expression',
    privacy: 'sensitive',
  });
  for (const [store, restored, proposal, producer] of [
    [profiles, new RedisProfileUpdateProposalStore(redis), profile, 'F231'],
    [tastes, new RedisTasteProposalStore(redis), taste, 'F221'],
  ]) {
    const id = proposal.proposalId ?? proposal.id;
    assert.equal((await restored.get(id)).sourceRole, 'watcher');
    await store.commitEnvelope(id, {
      canonicalProposalId: id,
      sourceFeatureId: producer,
      ownerUserId: 'alice',
      requesterCatId: 'codex62-sol',
      originRef: { kind: 'message', threadId: 'thread', messageId: 'original' },
      approvalCardRef: { threadId: 'thread', messageId: 'anonymous-card' },
      createdAt: proposal.createdAt,
    });
    assert.equal((await restored.get(id)).sourceRole, 'watcher');
    assert.equal((await restored.get(id)).publication.envelope.requesterCatId, 'codex62-sol');
  }
});
