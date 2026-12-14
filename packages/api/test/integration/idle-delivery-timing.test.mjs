import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationQueue } from '../../src/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationRegistry } from '../../src/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { InvocationTracker } from '../../src/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../src/domains/cats/services/agents/invocation/QueueProcessor.js';
import { routeSerial } from '../../src/domains/cats/services/agents/routing/route-serial.js';
import { SessionManager } from '../../src/domains/cats/services/session/SessionManager.js';
import { InMemoryTurnExecutionStore } from '../../src/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { InvocationRecordStore } from '../../src/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { MessageStore } from '../../src/domains/cats/services/stores/ports/MessageStore.js';
import { messagesRoutes } from '../../src/routes/messages.js';

// Exercise the real HTTP, queue and history path with controlled thread and provider reads.
test(
  'idle delivery leaves the queue after context preparation and before provider startup',
  { timeout: 15000 },
  async (t) => {
    const queue = new InvocationQueue(undefined, {
      onAdmitted: ({ threadId }) => {
        void processor.requestDrain(threadId);
      },
    });
    const messages = new MessageStore();
    const turns = new InMemoryTurnExecutionStore();
    const records = new InvocationRecordStore();
    const registry = new InvocationRegistry({ turnExecutionStore: turns });
    const tracker = new InvocationTracker();
    const pendingTargets = [];
    const debugStarts = [];
    let providerBarrier, contextBarrier, providerEntered, contextEntered;
    const service = {
      async *invoke() {
        providerEntered.resolve('provider');
        await providerBarrier?.promise;
        yield { type: 'text', catId: 'opus', content: 'fixture result', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const deps = {
      services: { opus: service },
      messageStore: messages,
      invocationDeps: {
        registry,
        turnExecutionStore: turns,
        sessionManager: new SessionManager(),
        apiUrl: 'http://127.0.0.1:0',
        threadStore: {
          async get(id) {
            contextEntered.resolve('context');
            await contextBarrier?.promise;
            return {
              id,
              createdBy: 'owner',
              projectPath: '/tmp',
              createdAt: 1,
              lastActiveAt: 1,
              title: null,
              participants: [],
            };
          },
          addParticipants: async () => {},
          updateParticipantActivity: async () => {},
          consumeMentionRoutingFeedback: async () => null,
        },
      },
    };
    const router = {
      previewTargets: async () => ({ targetCats: [], reason: { kind: 'default_cat' } }),
      resolveExplicitTargets: async (targets) => [...targets],
      resolveTargetsAndIntent: async () => ({
        targetCats: ['opus'],
        intent: { intent: 'execute', explicit: true },
        hasMentions: true,
      }),
      resolveConversationTargetsAtAdmission: async (targets) => [...targets],
      async *routeExecution(userId, content, threadId, _messageId, targets, _intent, options) {
        yield* routeSerial(deps, targets, content, userId, threadId, options);
      },
      ackCollectedCursors: async () => {},
    };
    const socketManager = {
      broadcastAgentMessage() {},
      broadcastToRoom() {},
      emitToUser(_owner, type, data) {
        if (type === 'queue_updated') pendingTargets.push(data.queue.flatMap((row) => row.targetCats));
      },
    };
    const processor = new QueueProcessor({
      queue,
      messageStore: messages,
      invocationTracker: tracker,
      turnExecutionStore: turns,
      invocationRecordStore: {
        create: async (input) => records.create(input),
        get: (id) => records.get(id),
        update: async (id, update) => records.update(id, update),
      },
      router,
      socketManager,
      log: {
        debug(data, label) {
          if (label === 'Delivery queue preparation started') debugStarts.push(data);
        },
        info() {},
        warn() {},
        error() {},
      },
    });
    const app = Fastify();
    await app.register(messagesRoutes, {
      registry,
      messageStore: messages,
      invocationQueue: queue,
      queueProcessor: processor,
      invocationTracker: tracker,
      router,
      socketManager,
    });
    t.after(() => app.close());
    async function send(threadId) {
      const reply = await app.inject({
        method: 'POST',
        url: '/api/messages',
        headers: { 'x-cat-cafe-user': 'owner' },
        payload: { content: '@opus 简单消息', mentions: ['opus'], threadId },
      });
      assert.equal(reply.statusCode, 202, reply.body);
      return reply.json().userMessageId;
    }
    async function settle(threadId) {
      // Await causal terminal truth, not a fixed latency/sleep performance budget.
      const deadline = performance.now() + 2_000;
      while (performance.now() < deadline) {
        const response = messages.getByThread(threadId, 30, 'owner').find((m) => m.lifecycle?.kind === 'response');
        if (response?.lifecycle.status === 'completed') return response;
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.fail(
        `controlled provider result did not settle: ${JSON.stringify(messages.getByThread(threadId, 30, 'owner'))}`,
      );
    }
    for (const scenario of ['cold-idle', 'warm-idle', 'provider-blocked', 'context-blocked']) {
      pendingTargets.length = 0;
      debugStarts.length = 0;
      providerEntered = Promise.withResolvers();
      contextEntered = Promise.withResolvers();
      providerBarrier = scenario === 'provider-blocked' ? Promise.withResolvers() : undefined;
      contextBarrier = scenario === 'context-blocked' ? Promise.withResolvers() : undefined;
      const threadId = `timing-${scenario}`;
      const sourceId = await send(threadId);
      try {
        if (contextBarrier) {
          assert.equal(await Promise.race([contextEntered.promise, providerEntered.promise]), 'context');
          assert.equal(queue.list(threadId, 'owner').length, 1);
          assert.equal(
            messages.getByThread(threadId, 30, 'owner').some((m) => m.lifecycle?.kind === 'response'),
            false,
          );
          contextBarrier.resolve();
        }
        await providerEntered.promise;
        assert.equal(queue.list(threadId, 'owner').length, 0, 'provider startup must not hold delivered work in Queue');
        const source = messages.getById(sourceId);
        assert.equal(debugStarts.length, 1);
        assert.equal(debugStarts[0].sourceMessageId, source.id);
        assert.equal(debugStarts[0].threadId, threadId);
        assert.ok(Number.isFinite(debugStarts[0].queueAgeMs));
        assert.equal(debugStarts[0].content, undefined, 'timing logs must not include message bodies');
        assert.equal(source.lifecycle.dispatchRefs.length, 1);
        const ref = source.lifecycle.dispatchRefs[0];
        const response = messages.getById(ref.statusMessageId);
        assert.equal(response.lifecycle.kind, 'response');
        assert.ok(turns.get(response.lifecycle.invocationId));
        assert.deepEqual(pendingTargets.at(-1), []);
        providerBarrier?.resolve();
        const terminal = await settle(threadId);
        assert.equal(terminal.id, response.id);
        assert.equal(terminal.content, 'fixture result');
      } finally {
        providerBarrier?.resolve();
        contextBarrier?.resolve();
      }
    }
  },
);
