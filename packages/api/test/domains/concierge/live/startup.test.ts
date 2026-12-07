import '../../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { InvocationQueue } from '../../../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationRegistry } from '../../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { InvocationTracker } from '../../../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { InMemoryTurnExecutionStore } from '../../../../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { InvocationRecordStore } from '../../../../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import {
  MessageStore as MessageStore_1,
  settleLifecycleResponseInputs,
} from '../../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { messagesRoutes } from '../../../../dist/routes/messages.js';
import { CodexAppServerClient } from '../../../../src/domains/cats/services/agents/providers/CodexAppServerClient.ts';
import { MessageStore } from '../../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { MessageStore as MessageStore_2 } from '../../../../src/domains/cats/services/stores/ports/MessageStore.ts';
import { LiveCompanionCall } from '../../../../src/domains/concierge/live/LiveCompanionCall.ts';
import { LiveCompanionSessions } from '../../../../src/domains/concierge/live/LiveCompanionSessions.js';
import { sessionAuthPlugin, sessionRoute } from '../../../../src/infrastructure/session-auth.js';
import { conciergeLiveRoutes } from '../../../../src/routes/concierge-live.js';
import { companionConfigurationFixture } from '../../../helpers/companion-configuration-fixture.js';
import { wireFixture } from '../../../helpers/f317-live-wire-fixture.mjs';

describe('startup-errors', () => {
  async function fixture(dutyCatProfileId = 'codex') {
    const app = Fastify();
    const sessions = new LiveCompanionSessions();
    const messageStore = new MessageStore();
    const companion = companionConfigurationFixture({ dutyCatProfileId });
    const configStore = { get: () => companion.read() };
    let threadReads = 0;
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute);
    await app.register(conciergeLiveRoutes, {
      ownerUserId: 'default-user',
      companionSettings: () => configStore.get(),
      sessions,
      threadService: {
        getOrCreate: async () => {
          threadReads += 1;
          return 'home';
        },
      },
      messageStore,
      sessionChainStore: { getActive: async () => null },
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [resolve('../../docs')],
      publish() {},
    });
    const login = await app.inject({ method: 'GET', url: '/api/session' });
    const rawCookie = login.headers['set-cookie'];
    assert.ok(typeof rawCookie === 'string');
    const sessionCookie = rawCookie.split(';')[0];
    assert.ok(sessionCookie);
    const headers = { cookie: sessionCookie, origin: 'http://localhost:3011' };
    return {
      app,
      sessions,
      messageStore,
      configStore,
      threadReads: () => threadReads,
      request: () =>
        app.inject({
          method: 'POST',
          url: '/api/concierge/live',
          headers,
          payload: { allowHomeReads: true },
        }),
    };
  }

  test('an initialization failure is not reported as an active conversation or leaked to the surface', async (t) => {
    const { app, sessions, request } = await fixture();
    t.after(() => app.close());
    t.mock.method(sessions, 'prepare', async () => {
      throw new Error('credential file failed: /private/home/owner/secret');
    });
    const response = await request();
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, 'live_prepare_failed');
    assert.doesNotMatch(response.body, /active|credential|private|secret/);
  });

  test('configuration read failures remain distinct from missing cats and never echo storage details', async (t) => {
    const { app, configStore, request, threadReads } = await fixture();
    t.after(() => app.close());
    t.mock.method(configStore, 'get', async () => {
      throw new Error('private storage credential failed');
    });
    const response = await request();
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, 'live_configuration_unavailable');
    assert.doesNotMatch(response.body, /private|credential/);
    assert.equal(threadReads(), 0);
  });

  test('only a real occupied owner slot reports the retryable active-call conflict', async (t) => {
    const { app, sessions, messageStore, request } = await fixture();
    t.after(() => app.close());
    const call = await sessions.prepare({
      binding: { userId: 'default-user', threadId: 'home', catId: createCatId('codex'), callId: 'occupied' },
      messageStore,
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [resolve('../../docs')],
      verifyNativeBinding: async () => true,
      publish() {},
    });
    const response = await request();
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, 'live_call_active');
    assert.equal(sessions.get(call.id, 'default-user'), call);
    assert.equal(call.status().state, 'preparing', 'a rejected second call does not disturb the existing call');
  });
});

describe('startup-parent', () => {
  const cancelled = { type: 'done', catId: 'codex', errorCode: 'INVOCATION_CANCELLED' };
  const cases = [
    ['Host stop with error and done', [{ ...cancelled, type: 'error', error: 'Host stopped' }, cancelled], 'canceled'],
    ['Host stop with done only', [cancelled], 'canceled'],
    ['real failure before Host stop', [{ type: 'error', catId: 'codex', error: 'real failure' }, cancelled], 'failed'],
    ['real failure after Host stop', [cancelled, { type: 'error', catId: 'codex', error: 'real failure' }], 'failed'],
    ['successful peer survives Host stop', [cancelled, { type: 'done', catId: 'opus' }], 'succeeded'],
  ];

  function fixture(events, expected) {
    const records = new InvocationRecordStore();
    const tracker = new InvocationTracker();
    const queue = new InvocationQueue();
    const messages = new MessageStore_1();
    const turns = new InMemoryTurnExecutionStore();
    const parentIds = [];
    const completions = [];
    const targetCats = [...new Set(events.map((event) => event.catId))];
    const router = {
      previewTargets: async () => ({ targetCats: [], reason: { kind: 'default_cat' } }),
      resolveTargetsAndIntent: async () => ({ targetCats, intent: { intent: 'execute' } }),
      resolveExplicitTargets: async (targets) => [...targets],
      resolveConversationTargetsAtAdmission: async (targets) => (targets.length ? [...targets] : targetCats),
      async *routeExecution(userId, _content, threadId, _messageId, targets, _intent, options) {
        const responses = new Map();
        for (const catId of targets) {
          const input = {
            threadId,
            userId,
            catId,
            invocationId: `child-${catId}`,
            parentInvocationId: options.parentInvocationId,
            startedAt: Date.now(),
          };
          turns.createRunning({
            ...input,
            executionKind: 'ordinary',
            ...(catId === 'codex' ? { queueCompletionPolicy: 'explicit_source' } : {}),
          });
          responses.set(catId, await options.onLifecycleInvocationStarted(input));
        }
        // Controlled provider outcome is persisted through the actual History/turn owners.
        // Queue must derive the parent and successful receivers without replacing a canceled Live child.
        for (const event of events) yield { ...event, turnInvocationId: `child-${event.catId}`, timestamp: Date.now() };
        for (const catId of targets) {
          const status = catId === 'opus' ? 'succeeded' : expected === 'succeeded' ? 'canceled' : expected;
          turns.transitionTerminal(`child-${catId}`, {
            status,
            endedAt: Date.now(),
            terminalReason: 'controlled_native_outcome',
          });
          const responseId = responses.get(catId).responseMessageId;
          const result = messages.commitLifecycleResponseTerminal(responseId, {
            invocationId: `child-${catId}`,
            status: status === 'succeeded' ? 'completed' : status,
            completedAt: Date.now(),
            content: '',
            mentions: [],
            origin: 'stream',
          });
          assert.equal(result.kind, 'applied');
          await settleLifecycleResponseInputs(messages, result.message, responseId);
        }
      },
      ackCollectedCursors: async () => {},
    };
    const deps = {
      registry: new InvocationRegistry(),
      messageStore: messages,
      turnExecutionStore: turns,
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      router,
      invocationTracker: tracker,
      invocationQueue: queue,
      queue,
      invocationRecordStore: {
        async create(input) {
          const result = records.create(input);
          parentIds.push(result.invocationId);
          return result;
        },
        update: (id, input) => records.update(id, input),
        get: (id) => records.get(id),
      },
      threadStore: { get: async () => ({ id: 'home', createdBy: 'owner', title: 'Home' }) },
      log: { info() {}, warn() {}, error() {} },
    };
    const processor = new QueueProcessor(deps);
    const complete = processor.onInvocationComplete.bind(processor);
    processor.onInvocationComplete = async (...args) => {
      completions.push(args);
      return complete(...args);
    };
    return {
      records,
      tracker,
      queue,
      messages,
      processor,
      parentIds,
      completions,
      targetCats,
      deps: { ...deps, queueProcessor: processor },
    };
  }

  for (const [label, events, expected] of cases)
    for (const ingress of ['messages', 'queue']) {
      test(`${ingress} preserves each exact receiver through ${label}`, async (t) => {
        const h = fixture(events, expected);
        const app = Fastify();
        t.after(() => app.close());
        await app.register(messagesRoutes, h.deps);
        let sourceId;
        if (ingress === 'messages') {
          const response = await app.inject({
            method: 'POST',
            url: '/api/messages',
            headers: { 'x-cat-cafe-user': 'owner' },
            payload: { content: '@codex Host Live bootstrap', threadId: 'home', mentions: h.targetCats },
          });
          assert.equal(response.statusCode, 202, response.body);
          sourceId = response.json().userMessageId;
        } else {
          const from = { kind: 'user', userId: 'owner' };
          const admitted = await h.queue.send(
            h.messages,
            {
              from,
              userId: 'owner',
              threadId: 'home',
              content: 'Host Live bootstrap',
              mentions: h.targetCats,
              timestamp: Date.now(),
              deliveryStatus: 'queued',
            },
            {
              kind: 'conversation_input',
              from,
              userId: 'owner',
              threadId: 'home',
              content: 'Host Live bootstrap',
              targetCats: h.targetCats,
              intent: 'execute',
              ownerAuthProvenance: 'strict',
            },
          );
          assert.ok(admitted.message);
          sourceId = admitted.message.id;
        }
        await h.processor.requestDrain('home');
        const deadline = Date.now() + 2000;
        while (h.completions.length < 1 && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(h.completions.length, 1);
        assert.equal(h.completions[0][2], expected);
        assert.equal(h.records.get(h.parentIds[0]).status, expected);
        assert.deepEqual(
          h.records.get(h.parentIds[0]).successfulCatIds ?? [],
          expected === 'succeeded' ? ['opus'] : [],
        );
        const source = h.messages.getById(sourceId);
        assert.equal(source.lifecycle.dispatchRefs.length, h.targetCats.length);
        for (const catId of h.targetCats) {
          const ref = source.lifecycle.dispatchRefs.find((ref) => ref.targetId === catId);
          assert.ok(ref, 'each started receiver remains tied to its own original response');
          assert.equal(ref.phase, 'settled');
          const targetStatus = catId === 'opus' ? 'completed' : expected === 'succeeded' ? 'canceled' : expected;
          assert.equal(
            h.messages.getById(ref.statusMessageId).lifecycle.status,
            targetStatus === 'succeeded' ? 'completed' : targetStatus,
          );
          assert.equal(h.messages.getById(ref.statusMessageId).lifecycle.invocationId, `child-${catId}`);
        }
        assert.equal(h.queue.list('home', 'owner').length, 0);
      });
    }
});

describe('startup-revocation', () => {
  function deferred() {
    let resolve;
    const promise = new Promise((yes) => {
      resolve = yes;
    });
    return { promise, resolve };
  }

  for (const [phase, failed] of ['preflight', 'commit', 'initial_rpc', 'native_binding'].flatMap((phase) => [
    [phase, false],
    [phase, true],
  ])) {
    test(
      `actual Host ${failed ? 'failure' : 'Stop'} during ${phase} fences startup before cleanup finishes`,
      { timeout: 5000 },
      async () => {
        const pending = deferred();
        const entered = deferred();
        const cleanup = deferred();
        const call = await LiveCompanionCall.create({
          binding: { userId: 'owner', threadId: 'home', catId: createCatId('codex'), callId: `revocation-${phase}` },
          messageStore: new MessageStore_2(),
          mcpDistDir: resolve('../mcp-server/dist'),
          allowedDirectories: [resolve('../../docs')],
          publish() {},
          verifyNativeBinding: async () => {
            if (phase === 'native_binding') {
              entered.resolve();
              await pending.promise;
            }
            return true;
          },
        });
        const close = call.credentials.close.bind(call.credentials);
        call.credentials.close = async () => {
          await cleanup.promise;
          await close();
        };
        let finished = false;
        void call.finished.then(
          () => {
            finished = true;
          },
          () => {
            finished = true;
          },
        );
        const failure = new Error('actual Host failure');
        const fixture = wireFixture();
        const write = fixture.wire.write;
        fixture.wire.write = async (message) => {
          if (message.method === 'turn/start' && phase === 'initial_rpc') {
            fixture.writes.push(message);
            entered.resolve();
            await pending.promise;
            fixture.push({ id: message.id, result: { turn: { id: 'first' } } });
            return;
          }
          if (message.method === 'turn/interrupt') {
            fixture.writes.push(message);
            fixture.push({ id: message.id, result: {} });
            fixture.push(fixture.completed('first'));
            return;
          }
          await write(message);
        };
        let readyCompleted = 0;
        const drain = (async () => {
          try {
            for await (const _event of new CodexAppServerClient({ wire: fixture.wire }).run({
              thread: { kind: 'start' },
              interruptGraceMs: 20,
              prompt: {
                kind: 'preflight',
                settle: async () => {
                  if (phase === 'preflight') {
                    entered.resolve();
                    await pending.promise;
                  }
                  return { prompt: 'full Host prompt' };
                },
              },
              prepareRequest: (text) => ({
                v: 1,
                message: { body: text, sourceRefs: [] },
                nativeInstructions: [],
                runtime: {},
                tools: {},
                providerNativeVisibility: 'unknown',
              }),
              beforeProviderLaunch: async () => {
                if (phase === 'commit') {
                  entered.resolve();
                  await pending.promise;
                }
                return { requestGenerationId: 'startup', generationOrdinal: 1, sessionId: 'session' };
              },
              live: {
                finished: call.finished,
                startupSignal: call.startupSignal,
                acceptsInput: () => call.acceptsInput(),
                ready: async (id, client) => {
                  await call.ready(id, client);
                  readyCompleted++;
                },
                observe: (event) => call.observe(event),
              },
            })) {
              /* drain actual client events */
            }
            return null;
          } catch (error) {
            return error;
          }
        })();
        let stopping;
        try {
          await entered.promise;
          stopping = failed ? call.fail(failure) : call.stop();
          assert.equal(finished, false, 'actual cleanup is still pending');
          pending.resolve();
          const error = await drain;
          assert.equal(finished, false, 'startup must reject independently of cleanup completion');
          assert.equal(
            fixture.writes.filter((event) => event.method === 'turn/start').length,
            phase === 'initial_rpc' || phase === 'native_binding' ? 1 : 0,
          );
          if (failed) assert.equal(error, failure);
          else assert.equal(error?.code, 'INVOCATION_CANCELLED');
          assert.equal(readyCompleted, 0);
        } finally {
          pending.resolve();
          cleanup.resolve();
          await drain;
          await (stopping ?? call.stop());
        }
      },
    );
  }
});
