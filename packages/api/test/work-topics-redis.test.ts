import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import type { WorkTopicDelivery } from '@cat-cafe/shared';
import { ThreadKeys } from '../src/domains/cats/services/stores/redis-keys/thread-keys.js';
import { RedisWorkTopicStore } from '../src/domains/work-topics/store/RedisWorkTopicStore.js';
import { workTopicRedisFixture } from './helpers/work-topic-redis-harness.js';

const fixture = workTopicRedisFixture('work-topic-redis');

describe('RedisWorkTopicStore atomic writes', () => {
  after(() => fixture.close?.());

  /**
   * One isolated namespace per case. Every write and read goes through the same
   * prefixed client, so keys stay consistent and never leak into a shared instance.
   */
  function makeStore() {
    const redis = fixture.client(`wttest:${randomUUID()}:`);
    const store = new RedisWorkTopicStore(redis, { threadDetailKey: ThreadKeys.detail });
    const at = 1_000;
    const userId = 'user-a';
    const topicId = `wtopic_${randomUUID()}`;
    const threadId = `thread_${randomUUID()}`;

    async function seedTopic(id = topicId) {
      await redis.hset(`wt:detail:${id}`, {
        id,
        ownerUserId: userId,
        title: 't',
        objective: '',
        status: 'active',
        defaultBindingId: '',
        membershipVersion: '0',
        createdAt: String(at),
        updatedAt: String(at),
        archivedAt: '',
      });
    }
    async function seedThread() {
      await redis.hset(ThreadKeys.detail(threadId), { id: threadId, createdBy: userId, projectPath: '/repo/a' });
    }
    async function projectTopicId(): Promise<string | null> {
      return redis.hget(ThreadKeys.detail(threadId), 'workTopicId');
    }
    return { redis, store, at, userId, topicId, threadId, seedTopic, seedThread, projectTopicId };
  }

  it('writes membership, version and the reverse projection in one change', async () => {
    const { store, at, userId, topicId, threadId, seedTopic, seedThread, projectTopicId } = makeStore();
    await seedTopic();
    await seedThread();

    const added = await store.mutateMember({ userId, topicId, threadId, at, mode: 'add' });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    assert.equal(added.version, 1);
    assert.deepEqual(await store.listMembers(userId, topicId), [threadId]);
    assert.equal(await store.getMembershipVersion(topicId), 1);
    assert.equal(await projectTopicId(), topicId);

    // Idempotent add keeps the version and the projection.
    const again = await store.mutateMember({ userId, topicId, threadId, at, mode: 'add' });
    assert.equal(again.ok && again.version, 1);
    assert.equal(await projectTopicId(), topicId);
  });

  it('fails closed when the conversation hash does not exist', async () => {
    const { store, at, userId, topicId, threadId, seedTopic, projectTopicId } = makeStore();
    await seedTopic();
    const result = await store.mutateMember({ userId, topicId, threadId, at, mode: 'add' });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false ? result.reason : '', 'thread_missing');
    assert.deepEqual(await store.listMembers(userId, topicId), []);
    assert.equal(await projectTopicId(), null);
  });

  it('moves both topics and the projection atomically on transfer', async () => {
    const { store, at, userId, topicId, threadId, seedTopic, seedThread, projectTopicId } = makeStore();
    const fromTopicId = `wtopic_${randomUUID()}`;
    await seedTopic(fromTopicId);
    await seedTopic();
    await seedThread();
    await store.mutateMember({ userId, topicId: fromTopicId, threadId, at, mode: 'add' });

    const transferred = await store.transferMember({ userId, threadId, fromTopicId, toTopicId: topicId, at: at + 1 });
    assert.equal(transferred.ok, true);
    assert.deepEqual(await store.listMembers(userId, fromTopicId), []);
    assert.deepEqual(await store.listMembers(userId, topicId), [threadId]);
    assert.equal(await store.getMembershipVersion(fromTopicId), 2);
    assert.equal(await store.getMembershipVersion(topicId), 1);
    assert.equal(await projectTopicId(), topicId);

    await store.mutateMember({ userId, topicId, threadId, at: at + 2, mode: 'remove' });
    assert.equal(await projectTopicId(), null);
  });

  it('rejects a second transfer that still claims the stale source topic', async () => {
    const { store, at, userId, topicId, threadId, seedTopic, seedThread, projectTopicId } = makeStore();
    const first = `wtopic_${randomUUID()}`;
    const third = `wtopic_${randomUUID()}`;
    await seedTopic(first);
    await seedTopic(topicId);
    await seedTopic(third);
    await seedThread();
    await store.mutateMember({ userId, topicId: first, threadId, at, mode: 'add' });
    await store.transferMember({ userId, threadId, fromTopicId: first, toTopicId: topicId, at: at + 1 });

    // A parallel transfer still believes `first` owns the conversation.
    const stale = await store.transferMember({ userId, threadId, fromTopicId: first, toTopicId: third, at: at + 2 });
    assert.equal(stale.ok, false);
    assert.equal(stale.ok === false ? stale.reason : '', 'transfer_stale');
    assert.deepEqual(await store.listMembers(userId, third), []);
    assert.deepEqual(await store.listMembers(userId, topicId), [threadId]);
    assert.equal(await projectTopicId(), topicId);
  });

  it('never rolls membershipVersion back when a stale topic snapshot is saved', async () => {
    const { store, at, userId, topicId, threadId, seedTopic, seedThread } = makeStore();
    await seedTopic();
    await seedThread();
    const stale = await store.getTopic(topicId);
    assert.ok(stale);
    await store.mutateMember({ userId, topicId, threadId, at, mode: 'add' });
    assert.equal(await store.getMembershipVersion(topicId), 1);

    await store.saveTopic({ ...stale, title: 'renamed', membershipVersion: 0 });
    assert.equal(await store.getMembershipVersion(topicId), 1);
    assert.equal((await store.getTopic(topicId))?.title, 'renamed');
  });

  it('claims one delivery for parallel retries with the same idempotency key', async () => {
    const { store, topicId, seedTopic } = makeStore();
    await seedTopic();
    const delivery: WorkTopicDelivery = {
      deliveryId: 'wtdel_parallel',
      topicId,
      ownerUserId: 'user-a',
      idempotencyKey: 'retry-key',
      savedBy: { kind: 'human', actorId: 'user-a' },
      target: { kind: 'topic-file', relativePath: 'files/a.txt', sha256: 'a'.repeat(64), size: 1 },
      title: 'a.txt',
      mime: 'text/plain',
      createdAt: 5,
    };
    const [first, second] = await Promise.all([store.claimDelivery(delivery), store.claimDelivery(delivery)]);
    assert.equal(first.created !== second.created, true);
    assert.equal(first.delivery.deliveryId, delivery.deliveryId);
    assert.equal(second.delivery.deliveryId, delivery.deliveryId);
    assert.equal((await store.listDeliveries(topicId)).length, 1);
    assert.equal((await store.getDeliveryByIdempotencyKey(topicId, 'retry-key'))?.deliveryId, delivery.deliveryId);
  });

  it('commits the creation ticket inside the same atomic membership change', async () => {
    const { store, at, userId, topicId, threadId, seedTopic, seedThread } = makeStore();
    await seedTopic();
    await seedThread();
    const ticket = {
      threadId,
      workTopicId: topicId,
      requestedBindingId: null,
      resolvedProjectPath: '/repo/a',
      state: 'committed' as const,
    };
    const changed = await store.mutateMember({
      userId,
      topicId,
      threadId,
      at,
      mode: 'add',
      commitTicket: { userId, idempotencyKey: 'atomic-key', ticket },
    });
    assert.equal(changed.ok, true);
    assert.equal((await store.getThreadCreateTicket(userId, 'atomic-key'))?.state, 'committed');

    // A failed change must not leave a committed ticket behind.
    const missing = await store.mutateMember({
      userId,
      topicId,
      threadId: `thread_${randomUUID()}`,
      at: at + 1,
      mode: 'add',
      commitTicket: { userId, idempotencyKey: 'failed-key', ticket },
    });
    assert.equal(missing.ok, false);
    assert.equal(await store.getThreadCreateTicket(userId, 'failed-key'), null);

    // A committed ticket is final: a late request is refused, and its member
    // write is skipped rather than re-adding a conversation the user moved out.
    assert.equal(await store.putThreadCreateTicket(userId, 'atomic-key', { ...ticket, state: 'pending' }), false);
    await store.mutateMember({ userId, topicId, threadId, at: at + 2, mode: 'remove' });
    const late = await store.mutateMember({
      userId,
      topicId,
      threadId,
      at: at + 3,
      mode: 'add',
      commitTicket: { userId, idempotencyKey: 'atomic-key', ticket },
    });
    assert.equal(late.ok && late.ticketAlreadyCommitted, true);
    assert.deepEqual(await store.listMembers(userId, topicId), []);
  });
});
