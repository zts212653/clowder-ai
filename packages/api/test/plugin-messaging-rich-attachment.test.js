import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { createMessagingDomain } from '../dist/domains/messaging/messaging-service.js';
import { withPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import { createPluginMessagingHost } from '../dist/domains/plugin/host-surface/plugin-messaging-host.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const owner = 'rich-attachment-owner';
const catId = 'opus';
const invocationId = 'invocation-1';
const pluginId = '@fixture/publication';
const pluginInstanceId = 'plugin-instance-rich-attachment';
const card = { kind: 'card', v: 1, id: 'answer-1', title: 'published', meta: { tags: [] } };
const rich = (...blocks) => ({ v: 1, blocks });
const cardOf = (id) => ({ ...card, id });
const receipt = {
  pluginId,
  blockId: card.id,
  reference: 'ref-1',
  sourceMessageId: 'source-1',
  referenceRevision: 'rev-1',
};
const lifecycle = {
  kind: 'response',
  orderKey: '0000000000100:response-1',
  from: { kind: 'agent', catId },
  invocationId,
  targetId: catId,
  inputEntryIds: ['entry-1'],
  inputMessageIds: ['input-1'],
  status: 'processing',
  startedAt: 100,
};

const isolatedRedis = ownedRedisFixture('rich-attachment', { windowsTcp: true });

for (const backend of ['memory', 'redis']) {
  test(backend + ' attaches the authorized card to the original settled response or explicit post', async (t) => {
    const redis = backend === 'redis' ? isolatedRedis.client('rich-attachment-' + randomUUID() + ':') : undefined;
    if (redis) await redis.connect();
    const messages = redis ? new RedisMessageStore(redis, { ttlSeconds: 0 }) : new MessageStore();
    const threads = new ThreadStore();
    const thread = await threads.create(owner, 'Rich publication fixture');
    const foreign = await threads.create('foreign-owner', 'Foreign fixture');
    const notify = [];
    const createHost = (plugin, instance = pluginInstanceId) =>
      createPluginMessagingHost({
        pluginId: plugin,
        pluginInstanceId: instance,
        ownerUserId: owner,
        manifest: { pluginId: plugin },
        threadStore: threads,
        messageStore: messages,
        messaging: createMessagingDomain({ messageStore: messages }),
        onRichAttachmentPublished: (row) => notify.push(row),
      });
    const host = createHost(pluginId);
    const principal = {
      threadId: thread.id,
      userId: owner,
      catId,
      invocationId,
      async assertCurrent() {},
      assertWriteCurrent() {},
    };
    const call = (fn, changes = {}, instance = pluginInstanceId) =>
      withPluginCallContext(instance, { ...principal, ...changes }, fn);
    const append = (overrides = {}) =>
      messages.append({
        userId: owner,
        threadId: thread.id,
        from: { kind: 'agent', catId },
        content: 'Original body',
        mentions: [],
        timestamp: 100,
        origin: 'stream',
        lifecycle,
        ...overrides,
      });
    const row = await append();
    const attach = (changes = {}) =>
      host.appendRichAttachment({
        threadId: thread.id,
        messageId: row.id,
        reference: receipt.reference,
        sourceMessageId: receipt.sourceMessageId,
        referenceRevision: receipt.referenceRevision,
        block: card,
        ...changes,
      });
    assert.equal(await attach(), null);
    assert.equal(await call(attach), null, 'a processing response has no settled result');
    assert.equal(
      (
        await messages.commitLifecycleResponseTerminal(row.id, {
          ...lifecycle,
          status: 'completed',
          completedAt: 200,
          content: 'Settled original',
          mentions: [],
          origin: 'stream',
        })
      ).kind,
      'applied',
    );

    for (const incorrect of [
      { userId: 'foreign-owner' },
      { catId: 'codex' },
      { invocationId: 'wrong-invocation' },
      { threadId: foreign.id },
      { assertWriteCurrent: undefined },
    ])
      assert.equal(await call(attach, incorrect), null);
    await assert.rejects(
      call(attach, {
        assertWriteCurrent: () => {
          throw new Error('revoked');
        },
      }),
      /revoked/,
    );
    await assert.rejects(
      call(() => attach({ pluginId: '@fixture/forged' })),
      /Invalid rich attachment/,
    );
    assert.equal((await messages.getById(row.id)).extra?.richAttachments, undefined);

    const result = { messageId: row.id, blockId: card.id };
    assert.deepEqual(await call(attach), result);
    assert.deepEqual(await call(attach), result);
    assert.equal(await call(() => attach({ referenceRevision: 'changed' })), null);
    assert.equal(await call(() => attach({ block: { ...card, title: 'changed' } })), null);
    const other = createHost('@fixture/other', 'other-instance');
    assert.equal(
      await call(
        () =>
          other.appendRichAttachment({
            threadId: thread.id,
            messageId: row.id,
            reference: 'ref-1',
            block: card,
          }),
        {},
        'other-instance',
      ),
      null,
    );
    assert.equal(notify.length, 1, 'no side effect on exact replay or conflict');
    const stored = await messages.getById(row.id);
    assert.deepEqual(stored.extra.richAttachments, [receipt]);
    const ref = { threadId: thread.id, messageId: row.id };
    assert.deepEqual((await call(() => host.readPublished(ref))).publication.richAttachments, [receipt]);
    assert.equal(
      (await call(() => other.readPublished(ref), {}, 'other-instance')).publication.richAttachments,
      undefined,
    );
    assert.equal(await call(() => host.readPublished(ref), { userId: 'foreign-owner' }), null);

    const previous = await append({ origin: 'callback', lifecycle: undefined, extra: { isExplicitPost: true } });
    const historical = {
      v: 1,
      publicationRef: 'message-search-answer:' + 'a'.repeat(64),
      blockId: 'legacy-answer',
      responseDigest: 'b'.repeat(64),
    };
    assert.ok(
      await messages.attachMessageSearchAnswer(previous.id, {
        ownerUserId: owner,
        threadId: thread.id,
        catId,
        binding: historical,
      }),
    );
    const memory = createHost('official.memory', 'legacy-reader');
    const previousRef = { threadId: thread.id, messageId: previous.id };
    assert.deepEqual(
      (await call(() => memory.readPublished(previousRef), {}, 'legacy-reader')).publication.richAttachments,
      [
        {
          pluginId: 'official.memory',
          blockId: historical.blockId,
          reference: historical.publicationRef,
          referenceRevision: historical.responseDigest,
        },
      ],
    );
    assert.equal((await call(() => host.readPublished(previousRef))).publication.richAttachments, undefined);
    assert.equal((await messages.getById(previous.id)).extra.richAttachments, undefined);

    assert.deepEqual(stored.extra.rich.blocks, [card]);
    assert.equal(stored.content, 'Settled original');

    const ordinary = cardOf('ordinary');
    await messages.updateExtra(row.id, {
      rich: rich(ordinary, { ...card, title: 'forged replacement' }),
      richAttachments: [{ ...receipt, pluginId: '@fixture/forged' }],
    });
    const updated = await messages.getById(row.id);
    assert.deepEqual(updated.extra.rich.blocks, [ordinary, card]);
    assert.deepEqual(updated.extra.richAttachments, [receipt]);
    await messages.updateExtra(row.id, { rich: rich(cardOf('replacement ordinary')) });
    assert.deepEqual(await call(attach), result, 'normal rich replacement preserves exact replay bytes');
    assert.equal(notify.length, 1);
    await assert.rejects(async () => append({ extra: { richAttachments: [receipt] } }), /dedicated Host transition/);

    const originalPost = await append({
      origin: 'callback',
      lifecycle: undefined,
      extra: {
        stream: { invocationId: 'parent', turnInvocationId: invocationId },
        isExplicitPost: true,
        rich: rich(card, ordinary),
      },
    });
    assert.deepEqual(await call(() => attach({ messageId: originalPost.id })), {
      messageId: originalPost.id,
      blockId: card.id,
    });
    assert.deepEqual((await messages.getById(originalPost.id)).extra.rich.blocks, [card, ordinary]);
    const wrongPost = await append({
      origin: 'callback',
      lifecycle: undefined,
      extra: { stream: { invocationId, turnInvocationId: 'sibling' }, isExplicitPost: true },
    });
    assert.equal(
      await call(() => attach({ messageId: wrongPost.id })),
      null,
      'a parent id cannot authorize a sibling post',
    );
    const legacyPost = await append({ origin: 'callback', lifecycle: undefined, extra: { isExplicitPost: true } });
    assert.equal(
      await call(() => attach({ messageId: legacyPost.id })),
      null,
      'a post flag alone does not grant authority',
    );
    const inherited = await append({
      origin: 'callback',
      lifecycle: undefined,
      extra: { stream: { invocationId, turnInvocationId: invocationId }, isExplicitPost: true },
    });
    const legacyBinding = {
      v: 1,
      publicationRef: 'message-search-answer:' + 'a'.repeat(64),
      blockId: card.id,
      responseDigest: 'a'.repeat(64),
    };
    const legacy = await messages.attachMessageSearchAnswer(inherited.id, {
      ownerUserId: owner,
      threadId: thread.id,
      catId,
      binding: legacyBinding,
    });
    assert.ok(legacy, 'verified historical card fixture');
    assert.equal(await call(() => attach({ messageId: inherited.id })), null);
    assert.deepEqual((await messages.getById(inherited.id)).extra.messageSearchAnswer, legacyBinding);
    assert.equal(
      await messages.attachMessageSearchAnswer(originalPost.id, {
        ownerUserId: owner,
        threadId: thread.id,
        catId,
        binding: legacyBinding,
      }),
      null,
    );

    const keyProducer = { kind: 'agent-key', fingerprint: 'a'.repeat(64) };
    const agentKeyPost = await append({
      origin: 'callback',
      lifecycle: undefined,
      extra: { isExplicitPost: true, explicitPostProducer: keyProducer },
    });
    const attachKeyPost = () => attach({ messageId: agentKeyPost.id });
    assert.equal(await call(attachKeyPost), null);
    assert.equal(
      await call(attachKeyPost, { explicitPostProducer: { ...keyProducer, fingerprint: 'b'.repeat(64) } }),
      null,
    );
    assert.equal(
      await call(attachKeyPost, {
        explicitPostProducer: keyProducer,
        invocationId: 'verified-agent-key',
        catId: 'codex',
      }),
      null,
    );
    assert.equal(
      await call(attach, { explicitPostProducer: keyProducer }),
      null,
      'an Agent Key cannot claim a response invocation',
    );
    const agentKeyReceipt = { messageId: agentKeyPost.id, blockId: card.id };
    assert.deepEqual(await call(attachKeyPost, { explicitPostProducer: keyProducer }), agentKeyReceipt);
    await messages.updateExtra(agentKeyPost.id, {
      rich: rich(ordinary),
      explicitPostProducer: { ...keyProducer, fingerprint: 'b'.repeat(64) },
    });
    const persistedKeyPost = await messages.getById(agentKeyPost.id);
    assert.deepEqual(persistedKeyPost.extra.explicitPostProducer, keyProducer);
    assert.deepEqual(persistedKeyPost.extra.rich.blocks, [ordinary, card]);
    assert.deepEqual(await call(attachKeyPost, { explicitPostProducer: keyProducer }), agentKeyReceipt);
    await assert.rejects(
      async () => append({ extra: { explicitPostProducer: keyProducer } }),
      /authenticated agent callback/,
    );

    const competing = await Promise.all(
      ['parallel-a', 'parallel-b'].map((id) =>
        call(() =>
          attach({
            messageId: originalPost.id,
            block: cardOf(id),
            reference: 'ref-' + id,
          }),
        ),
      ),
    );
    assert.deepEqual(
      competing.map((value) => value?.blockId),
      ['parallel-a', 'parallel-b'],
    );
    const afterRace = await messages.getById(originalPost.id);
    assert.deepEqual(afterRace.extra.richAttachments.map((binding) => binding.blockId).sort(), [
      'answer-1',
      'parallel-a',
      'parallel-b',
    ]);
    assert.equal(notify.length, 5);
    assert.equal(
      (await messages.getByThread(thread.id, 20, owner)).length,
      7,
      'the explicitly seeded messages are the only stored rows',
    );

    await messages.softDelete(row.id, owner);
    assert.equal(await call(attach), null, 'deleted response never replays as an active attachment');
  });
}
