/**
 * Regression tests for clowder-ai#488:
 * Verify that multi_mention aggregated summaries flow through the unified
 * PublishingMessageStore -> message.publish -> SubscriptionDelivery path
 * with the same persisted messageId and a non-user system actor.
 */
import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import Fastify from 'fastify';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createMessagingDomain } from '../../dist/domains/messaging/messaging-service.js';
import { createPublishingMessageStore } from '../../dist/domains/messaging/publishing-message-store.js';
import { createMessagingStores } from '../../dist/domains/messaging/stores/factory.js';
import { createSubscriptionDelivery } from '../../dist/domains/messaging/subscription-delivery.js';
import { registerCallbackAuthHook } from '../../dist/routes/callback-auth-prehandler.js';
import {
  registerMultiMentionRoutes,
  resetMultiMentionOrchestrator,
} from '../../dist/routes/callback-multi-mention-routes.js';
import {
  adaptInvocationQueue,
  adaptMessageStore,
  appendTestLifecycleResponseSource,
} from '../helpers/message-from-fixtures.js';

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('clowder-ai#488: multi_mention aggregated summary unified message.publish delivery', () => {
  let activeApp = null;

  afterEach(async () => {
    resetMultiMentionOrchestrator();
    if (activeApp) {
      await activeApp.close();
      activeApp = null;
    }
  });

  test('publishes aggregated summary with system actor and delivers the exact persisted messageId to IM subscribers', async () => {
    const threadId = 'thread-im-multi-mention';
    const subscriberId = 'connector:feishu';
    const stores = createMessagingStores();
    const publishFailures = [];
    const delivered = [];
    const roomEvents = [];
    const completeHooks = new Map();

    const rawStore = adaptMessageStore(new MessageStore());
    let delivery;
    const messageStore = createPublishingMessageStore(rawStore, {
      events: stores.events,
      onPublished: (publishedThreadId) => {
        if (delivery) void delivery.drain(publishedThreadId);
      },
      onPublishFailure: (error, stored) => publishFailures.push({ error, stored }),
    });

    const messaging = createMessagingDomain({
      messageStore,
      stores,
      invokeTrigger: {
        async trigger() {
          return { accepted: true };
        },
      },
    });

    delivery = createSubscriptionDelivery({
      messaging,
      presentation: async (tid, actor) => ({
        actor: { displayName: actor.id, emoji: actor.kind === 'cat' ? '🐱' : '🔌' },
        thread: { shortId: tid },
      }),
      delivery: {
        async deliver(targetId, input) {
          delivered.push({ targetId, input });
          return { deliveryId: input.deliveryId };
        },
      },
    });

    // Register a real IM connector subscription on the thread (same path Feishu/Telegram plugins use)
    const { handleId } = await messaging.issueThreadHandle({
      pluginInstanceId: subscriberId,
      threadId,
      userId: 'user-1',
      scope: { canSend: false, canSubscribe: true },
    });
    await delivery.register({
      subscriberId,
      threadId,
      handleId,
    });

    const records = new Map();
    const registry = {
      register(catId, tid, userId) {
        const id = `inv-${records.size}`;
        const token = `tok-${records.size}`;
        records.set(id, {
          catId,
          threadId: tid,
          userId,
          invocationId: id,
          callbackToken: token,
          ownerAuthProvenance: 'strict',
        });
        return { invocationId: id, callbackToken: token };
      },
      async verify(invocationId, callbackToken) {
        const r = records.get(invocationId);
        if (!r || r.callbackToken !== callbackToken) return { ok: false, reason: 'invalid' };
        return { ok: true, record: r };
      },
    };
    const socketManager = {
      broadcastToRoom(room, event, payload) {
        roomEvents.push({ room, event, payload });
      },
      emitToUser() {},
    };
    const invocationQueue = adaptInvocationQueue(new InvocationQueue());
    const queueProcessor = {
      registerEntryCompleteHook(entryId, hook) {
        completeHooks.set(entryId, hook);
      },
      unregisterEntryCompleteHook(entryId) {
        completeHooks.delete(entryId);
      },
    };

    const app = Fastify({ logger: false });
    registerCallbackAuthHook(app, registry);
    registerMultiMentionRoutes(app, {
      messageStore,
      socketManager,
      router: {
        async routeExecution() {
          return [];
        },
      },
      invocationRecordStore: {
        create: async () => ({ outcome: 'created', invocationId: 'inv-mm-1' }),
        update: async () => ({}),
        get: async () => null,
      },
      invocationQueue,
      queueProcessor,
    });
    activeApp = app;

    const creds = registry.register('opus', threadId, 'user-1');
    await appendTestLifecycleResponseSource(rawStore, {
      ...creds,
      threadId,
      catId: 'opus',
      userId: 'user-1',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/callbacks/multi-mention',
      headers: {
        'x-invocation-id': creds.invocationId,
        'x-callback-token': creds.callbackToken,
      },
      payload: {
        targets: ['codex'],
        question: '请确认飞书汇总投递',
        callbackTo: 'opus',
      },
    });
    assert.equal(res.statusCode, 200, res.payload);
    assert.equal(completeHooks.size, 1);

    const [[entryId, hook]] = [...completeHooks.entries()];
    hook(entryId, 'succeeded', 'Codex 审查通过');

    await waitFor(() => delivered.some((d) => d.input.envelope.actor.id === 'multi-mention-result'));

    assert.equal(publishFailures.length, 0);
    const persisted = (await rawStore.getByThread(threadId)).find(
      (m) => m.source?.connector === 'multi-mention-result',
    );
    assert.ok(persisted, 'aggregated summary must be persisted in message store');
    assert.deepEqual(persisted.from, { kind: 'system', service: 'multi-mention-result' });

    const summaryDelivery = delivered.find((d) => d.input.envelope.messageId === persisted.id);
    assert.ok(summaryDelivery, 'IM subscriber must receive message.publish with the exact persisted messageId');
    assert.equal(summaryDelivery.targetId, subscriberId);
    assert.deepEqual(summaryDelivery.input.envelope.actor, { kind: 'system', id: 'multi-mention-result' });
    assert.equal(summaryDelivery.input.envelope.payload.provenance.origin.kind, 'host');
    const textElement = summaryDelivery.input.envelope.payload.elements.find((e) => e.kind === 'text');
    assert.match(textElement?.payload?.text ?? '', /## Multi-Mention 结果汇总/);
    assert.match(textElement?.payload?.text ?? '', /Codex 审查通过/);

    assert.ok(
      roomEvents.some((e) => e.event === 'connector_message' && e.payload?.message?.id === persisted.id),
      'socket broadcast must remain intact with the same persisted messageId',
    );
  });
});
