/**
 * Regression tests for clowder-ai#488:
 * Multi-mention aggregated result summary must be delivered to external
 * connectors via outboundHook (including late-bound getOutboundHook),
 * while degrading gracefully when outbound delivery throws.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import './helpers/setup-cat-registry.js';
import Fastify from 'fastify';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import {
  registerMultiMentionRoutes,
  resetMultiMentionOrchestrator,
} from '../dist/routes/callback-multi-mention-routes.js';
import {
  adaptInvocationQueue,
  adaptMessageStore,
  appendTestLifecycleResponseSource,
} from './helpers/message-from-fixtures.js';

function createHarness({ outboundHook, getOutboundHook } = {}) {
  const records = new Map();
  const registry = {
    register(catId, threadId, userId) {
      const id = `inv-${records.size}`;
      const token = `tok-${records.size}`;
      records.set(id, {
        catId,
        threadId,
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
    isLatest: () => true,
    claimClientMessageId: () => true,
  };

  const roomEvents = [];
  const socketManager = {
    broadcastAgentMessage() {},
    broadcastToRoom(room, event, data) {
      roomEvents.push({ room, event, data });
    },
    emitToUser() {},
  };

  const messageStore = adaptMessageStore(new MessageStore());
  const invocationQueue = adaptInvocationQueue(new InvocationQueue());
  const completeHooks = new Map();
  const queueProcessor = {
    registerEntryCompleteHook(entryId, hook) {
      completeHooks.set(entryId, hook);
    },
    unregisterEntryCompleteHook(entryId) {
      completeHooks.delete(entryId);
    },
  };

  const router = {
    async routeExecution() {
      return [];
    },
  };

  let invCounter = 0;
  const invocationRecordStore = {
    create: async () => ({ outcome: 'created', invocationId: `inv-mm-${invCounter++}` }),
    update: async () => ({}),
    get: async () => null,
  };

  const app = Fastify({ logger: false });
  registerCallbackAuthHook(app, registry);
  registerMultiMentionRoutes(app, {
    messageStore,
    socketManager,
    router,
    invocationRecordStore,
    invocationQueue,
    queueProcessor,
    ...(outboundHook ? { outboundHook } : {}),
    ...(getOutboundHook ? { getOutboundHook } : {}),
  });

  return { app, registry, messageStore, roomEvents, completeHooks };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('clowder-ai#488: multi_mention aggregated summary outbound delivery', () => {
  let activeApp = null;

  afterEach(async () => {
    resetMultiMentionOrchestrator();
    if (activeApp) {
      await activeApp.close();
      activeApp = null;
    }
  });

  test('delivers aggregated multi-mention summary via late-bound getOutboundHook', async () => {
    const delivered = [];
    let lateHook;

    const { app, registry, messageStore, roomEvents, completeHooks } = createHarness({
      getOutboundHook: () => lateHook,
    });
    activeApp = app;

    // Bind after route registration (mirrors index.ts callbackOpts.outboundHook late-binding)
    lateHook = {
      async deliver(threadId, content, catId, richBlocks, threadMeta, origin, triggerMessageId) {
        delivered.push({ threadId, content, catId, origin, triggerMessageId });
      },
    };

    const creds = registry.register('opus', 'thread-im-1', 'user-1');
    appendTestLifecycleResponseSource(messageStore, {
      ...creds,
      threadId: 'thread-im-1',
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
    assert.equal(res.statusCode, 200);
    assert.equal(completeHooks.size, 1);

    const [[entryId, hook]] = [...completeHooks.entries()];
    hook(entryId, 'succeeded', 'Codex 审查通过');

    await waitFor(() => delivered.length === 1);

    assert.equal(delivered[0].threadId, 'thread-im-1');
    assert.equal(delivered[0].catId, 'opus');
    assert.equal(delivered[0].origin, 'multi-mention-result');
    assert.match(delivered[0].content, /## Multi-Mention 结果汇总/);
    assert.match(delivered[0].content, /Codex 审查通过/);
    assert.ok(delivered[0].triggerMessageId);
    assert.ok(roomEvents.some((e) => e.event === 'connector_message'));
  });

  test('degrades gracefully when outboundHook.deliver throws without breaking persistence/broadcast', async () => {
    let deliverAttempted = false;
    const { app, registry, messageStore, roomEvents, completeHooks } = createHarness({
      outboundHook: {
        async deliver() {
          deliverAttempted = true;
          throw new Error('connector temporarily unreachable');
        },
      },
    });
    activeApp = app;

    const creds = registry.register('opus', 'thread-im-2', 'user-1');
    appendTestLifecycleResponseSource(messageStore, {
      ...creds,
      threadId: 'thread-im-2',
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
        question: '容错测试',
        callbackTo: 'opus',
      },
    });
    assert.equal(res.statusCode, 200);

    const [[entryId, hook]] = [...completeHooks.entries()];
    hook(entryId, 'succeeded', '回复内容');

    await waitFor(() => deliverAttempted && roomEvents.some((e) => e.event === 'connector_message'));
    assert.equal(deliverAttempted, true);
  });
});
