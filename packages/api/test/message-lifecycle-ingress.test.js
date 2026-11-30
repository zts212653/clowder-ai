import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { isHydratedMessageBundle } from '@cat-cafe/shared';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';

const { InvocationQueue } = await import('../dist/domains/cats/services/agents/invocation/InvocationQueue.js');
const { InvocationRegistry } = await import('../dist/domains/cats/services/agents/invocation/InvocationRegistry.js');
const { messagesRoutes } = await import('../dist/routes/messages.js');
const { messageBundleRoutes } = await import('../dist/routes/message-bundles.js');
const { sendMessageSchema } = await import('../dist/routes/messages.schema.js');

/** Poll until a condition holds, so timing cases do not depend on wall-clock sleeps. */
async function waitFor(predicate, description, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function createDependencies(overrides = {}) {
  let messageSequence = 0;
  const messagesByIdempotencyKey = new Map();
  const append = mock.fn(async (message) => ({ id: `message-${++messageSequence}`, ...message }));
  const appendWithQueueLedgerAdmission = mock.fn(async (message, buildAdmission, ledgerStore, maxQueued) => {
    const replay = message.idempotencyKey ? messagesByIdempotencyKey.get(message.idempotencyKey) : null;
    if (replay) {
      const expected = buildAdmission(replay.id);
      const entries = (await Promise.all(expected.map((entry) => ledgerStore.get(entry.threadId, entry.id)))).filter(
        Boolean,
      );
      return { outcome: 'enqueued', message: replay, entries, deduped: true };
    }
    const stored = await append(message);
    const entries = buildAdmission(stored.id);
    const admitted = await ledgerStore.enqueue(entries, maxQueued);
    if (admitted.outcome === 'full') return { outcome: 'full' };
    assert.equal(admitted.outcome, 'enqueued');
    if (message.idempotencyKey) messagesByIdempotencyKey.set(message.idempotencyKey, stored);
    return { outcome: 'enqueued', message: stored, entries: admitted.entries, deduped: false };
  });
  const dependencies = {
    registry: new InvocationRegistry(),
    messageStore: {
      append,
      appendWithQueueLedgerAdmission,
      getById: mock.fn(async () => null),
      getByIdempotencyKey: mock.fn(async (_userId, _threadId, key) => messagesByIdempotencyKey.get(key) ?? null),
      getByThread: mock.fn(async () => []),
      getByThreadBefore: mock.fn(async () => []),
      getByThreadAfter: mock.fn(async () => []),
    },
    socketManager: {
      broadcastAgentMessage: mock.fn(),
      broadcastToRoom: mock.fn(),
      emitToUser: mock.fn(),
    },
    router: {
      previewTargets: async () => ({ targetCats: [], reason: { kind: 'default_cat' } }),
      resolveTargetsAndIntent: mock.fn(async () => ({
        targetCats: ['opus'],
        routing_warnings: [],
        intent: { intent: 'execute' },
      })),
      resolveExplicitTargets: mock.fn(async (cats) => cats),
      resolveAdmissionTargets: mock.fn((cats) => cats),
      resolveConversationTargetsAtAdmission: mock.fn(async (cats) => (cats.length > 0 ? cats : ['opus'])),
      routeExecution: mock.fn(async function* () {
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      }),
      ackCollectedCursors: mock.fn(async () => {}),
      route: mock.fn(async function* () {
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      }),
    },
    invocationTracker: {
      has: mock.fn(() => false),
      tryStartThreadAll: mock.fn(() => new AbortController()),
      startAll: mock.fn(() => new AbortController()),
      completeAll: mock.fn(),
      isDeleting: mock.fn(() => false),
    },
    invocationRecordStore: {
      create: mock.fn(async () => ({ outcome: 'created', invocationId: 'invocation-1' })),
      update: mock.fn(async () => ({})),
      get: mock.fn(async () => null),
    },
    queueProcessor: {
      tryAutoAppendExactEntry: mock.fn(async () => ({ outcome: 'rejected', reason: 'append_unavailable' })),
      requestDrain: mock.fn(async () => {}),
    },
    threadStore: {
      get: mock.fn(async () => ({ id: 'thread-1', createdBy: 'user-1' })),
      updateTitle: mock.fn(async () => {}),
    },
    ...overrides,
  };
  dependencies.invocationQueue ??= new InvocationQueue(undefined, {
    projectRoot: dependencies.projectRoot,
    invocationTracker: dependencies.invocationTracker,
    resolveCarrierCapability: (catId) => dependencies.router.freshnessCarrierCapability?.(catId),
    // HTTP admission updates its target array after commit. Snapshot the mock
    // argument so these assertions describe resolution-time input.
    resolveTargets: (requested, threadId) =>
      requested.length > 0
        ? dependencies.router.resolveExplicitTargets(requested, threadId)
        : dependencies.router.resolveConversationTargetsAtAdmission([...requested], threadId),
    onAdmitted: ({ threadId }) => {
      void dependencies.queueProcessor.requestDrain(threadId);
    },
  });
  return dependencies;
}

describe('canonical message lifecycle ingress', () => {
  let app;
  let dependencies;

  beforeEach(async () => {
    dependencies = createDependencies();
    app = Fastify();
    await app.register(messagesRoutes, dependencies);
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
  });

  it('queues an ordinary idle-thread input instead of invoking the provider directly', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: 'single ingress', threadId: 'thread-1' },
    });

    assert.equal(response.statusCode, 202, response.body);
    const body = JSON.parse(response.body);
    assert.equal(body.status, 'queued');
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.from, { kind: 'user', userId: 'user-1' });
    assert.equal('source' in entry, false, 'Queue sender identity must have one MessageFrom truth');
    const appended = dependencies.messageStore.append.mock.calls[0].arguments[0];
    assert.deepEqual(appended.from, { kind: 'user', userId: 'user-1' });
    assert.equal(appended.provenance?.author, undefined, 'History provenance must not duplicate MessageFrom');
    assert.equal(dependencies.invocationRecordStore.create.mock.calls.length, 0);
    assert.equal(dependencies.router.routeExecution.mock.calls.length, 0);
    assert.equal(dependencies.queueProcessor.requestDrain.mock.calls.length, 1);
  });

  it('HTTP acknowledges durable admission while Queue progress is still pending', async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    dependencies.queueProcessor.requestDrain.mock.mockImplementation(() => pending);
    try {
      const response = await Promise.race([
        app.inject({
          method: 'POST',
          url: '/api/messages',
          headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
          payload: { content: 'accept without native ACK', threadId: 'thread-1' },
        }),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('HTTP waits for Queue progress')), 1000);
          timer.unref();
        }),
      ]);
      assert.equal(response.statusCode, 202, response.body);
      assert.ok(dependencies.invocationQueue.list('thread-1', 'user-1')[0]);
      assert.equal(dependencies.queueProcessor.requestDrain.mock.calls.length, 1);
    } finally {
      release();
    }
  });

  it('common Queue admission persists the product default for an omitted one-shot choice', async () => {
    dependencies.invocationTracker.has.mock.mockImplementation(() => true);
    dependencies.invocationTracker.getUserId = mock.fn(() => 'user-1');
    dependencies.invocationTracker.getExecutionId = mock.fn(() => 'parent-1');
    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: 'use the current scoped default', threadId: 'thread-1' },
    });
    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.equal(entry.delivery.authorIntentByTarget.opus.requested, 'next_work');
    assert.equal(dependencies.queueProcessor.requestDrain.mock.calls.length, 1);
  });

  it('persists the guided parent and delegates progress to the Queue drain', async () => {
    dependencies.invocationTracker.has.mock.mockImplementation(() => true);
    dependencies.invocationTracker.getUserId = mock.fn(() => 'user-1');
    dependencies.invocationTracker.getExecutionId = mock.fn(() => 'parent-1');
    dependencies.router.freshnessCarrierCapability = mock.fn(() => ({
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      activeInvocationGuidance: 'supported',
      deliverySemantics: 'exact_active_turn',
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'append to the current writer',
        threadId: 'thread-1',
        messageDisposition: 'continue_current',
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.delivery.authorIntentByTarget.opus, {
      requested: 'continue_current',
      boundParentInvocationId: 'parent-1',
      carrierCapability: {
        provider: 'openai_codex',
        carrier: 'codex_app_server',
        activeInvocationGuidance: 'supported',
        deliverySemantics: 'exact_active_turn',
      },
    });
    assert.deepEqual(
      dependencies.queueProcessor.requestDrain.mock.calls.map((call) => call.arguments),
      [['thread-1']],
    );
    assert.equal(dependencies.queueProcessor.tryAutoAppendExactEntry.mock.calls.length, 0);
  });

  it('delegates multi-target progress once and returns every exact target identity', async () => {
    dependencies.router.resolveExplicitTargets.mock.mockImplementation(async (cats) => cats);
    dependencies.invocationTracker.has.mock.mockImplementation(() => true);
    dependencies.invocationTracker.getUserId = mock.fn(() => 'user-1');
    dependencies.invocationTracker.getExecutionId = mock.fn((_threadId, catId) => `parent-${catId}`);
    dependencies.router.freshnessCarrierCapability = mock.fn(() => ({
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      activeInvocationGuidance: 'supported',
      deliverySemantics: 'exact_active_turn',
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'guide both replies',
        threadId: 'thread-1',
        mentions: ['opus', 'codex'],
        messageDisposition: 'continue_current',
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    const body = response.json();
    assert.equal(body.entries.length, 2);
    assert.deepEqual(
      body.entries.map((entry) => entry.targetCatId),
      ['opus', 'codex'],
    );
    assert.deepEqual(
      dependencies.queueProcessor.requestDrain.mock.calls.map((call) => call.arguments),
      [['thread-1']],
    );
    assert.equal(dependencies.queueProcessor.tryAutoAppendExactEntry.mock.calls.length, 0);
    assert.equal(new Set(body.entries.map((entry) => entry.entryId)).size, 1);
  });

  it('preserves an explicit next-work request without offering it to auto-append', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: 'do this later', threadId: 'thread-1', messageDisposition: 'next_work' },
    });

    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.equal(entry.delivery.authorIntentByTarget.opus.requested, 'next_work');
    assert.equal(dependencies.queueProcessor.tryAutoAppendExactEntry.mock.calls.length, 0);
  });

  it('binds an ordinary unmentioned input to the canonical conversation fallback before enqueue', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async (_content, _threadId, options) => {
      assert.equal(options.allowFallback, false);
      return {
        targetCats: [],
        intent: { intent: 'execute' },
        hasMentions: false,
        routing_warnings: [],
      };
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: 'continue without choosing a member yet', threadId: 'thread-1' },
    });

    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.targets, ['opus']);
    assert.deepEqual(dependencies.router.resolveConversationTargetsAtAdmission.mock.calls[0].arguments, [
      [],
      'thread-1',
    ]);
    assert.deepEqual(dependencies.messageStore.append.mock.calls[0].arguments[0].mentions, []);
    assert.deepEqual(response.json().entries, [{ entryId: entry.id, targetCatId: 'opus' }]);
    assert.equal(dependencies.queueProcessor.requestDrain.mock.calls.length, 1);
  });

  it('guides the exact active fallback without rewriting an unmentioned source message', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async (_content, _threadId, options) => {
      assert.equal(options.allowFallback, false);
      return {
        targetCats: [],
        intent: { intent: 'execute' },
        hasMentions: false,
        routing_warnings: [],
      };
    });
    dependencies.router.resolveConversationTargetsAtAdmission = mock.fn(async () => ['opus']);
    dependencies.router.freshnessCarrierCapability = mock.fn(() => ({
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      activeInvocationGuidance: 'supported',
      deliverySemantics: 'exact_active_turn',
    }));
    dependencies.invocationTracker.has.mock.mockImplementation(() => true);
    dependencies.invocationTracker.getUserId = mock.fn(() => 'user-1');
    dependencies.invocationTracker.getExecutionId = mock.fn(() => 'parent-1');
    const participants = [];
    dependencies.threadStore.get.mock.mockImplementation(async () => ({
      id: 'thread-1',
      createdBy: 'user-1',
      participants: [...participants],
    }));
    dependencies.threadStore.addParticipants = mock.fn(async (_threadId, catIds) => {
      for (const catId of catIds) if (!participants.includes(catId)) participants.push(catId);
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'guide whoever is already replying',
        threadId: 'thread-1',
        messageDisposition: 'continue_current',
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    assert.deepEqual(dependencies.router.resolveConversationTargetsAtAdmission.mock.calls[0].arguments, [
      [],
      'thread-1',
    ]);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.targets, ['opus']);
    assert.deepEqual(entry.delivery.authorIntentByTarget.opus, {
      requested: 'continue_current',
      boundParentInvocationId: 'parent-1',
      carrierCapability: {
        provider: 'openai_codex',
        carrier: 'codex_app_server',
        activeInvocationGuidance: 'supported',
        deliverySemantics: 'exact_active_turn',
      },
    });
    assert.deepEqual(dependencies.messageStore.append.mock.calls[0].arguments[0].mentions, []);
    assert.deepEqual(dependencies.threadStore.addParticipants.mock.calls[0].arguments, ['thread-1', ['opus']]);
    assert.deepEqual(
      dependencies.queueProcessor.requestDrain.mock.calls.map((call) => call.arguments),
      [['thread-1']],
    );
    assert.equal(dependencies.queueProcessor.tryAutoAppendExactEntry.mock.calls.length, 0);
    assert.deepEqual(response.json().entries, [{ entryId: entry.id, targetCatId: 'opus' }]);
  });

  it('keeps the canonical fallback target queued when it has no current reply to guide', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async () => ({
      targetCats: [],
      intent: { intent: 'execute' },
      hasMentions: false,
      routing_warnings: [],
    }));
    dependencies.router.resolveConversationTargetsAtAdmission = mock.fn(async () => ['opus']);
    dependencies.router.freshnessCarrierCapability = mock.fn(() => ({
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      activeInvocationGuidance: 'supported',
      deliverySemantics: 'exact_active_turn',
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'queue when nobody is replying',
        threadId: 'thread-1',
        messageDisposition: 'continue_current',
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.targets, ['opus']);
    assert.equal(entry.delivery.authorIntentByTarget.opus.fallbackReason, 'no_active_parent');
    assert.deepEqual(response.json().entries, [{ entryId: entry.id, targetCatId: 'opus' }]);
    assert.deepEqual(
      dependencies.queueProcessor.requestDrain.mock.calls.map((call) => call.arguments),
      [['thread-1']],
    );
    assert.equal(dependencies.queueProcessor.tryAutoAppendExactEntry.mock.calls.length, 0);
  });

  it('leaves cutover fallback to Queue while persisting the exact author intent', async () => {
    dependencies.invocationTracker.has.mock.mockImplementation(() => true);
    dependencies.invocationTracker.getUserId = mock.fn(() => 'user-1');
    dependencies.invocationTracker.getExecutionId = mock.fn(() => 'parent-1');
    dependencies.router.freshnessCarrierCapability = mock.fn(() => ({
      provider: 'openai_codex',
      carrier: 'codex_app_server',
      activeInvocationGuidance: 'supported',
      deliverySemantics: 'exact_active_turn',
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'queue if the reply closes at the cutover',
        threadId: 'thread-1',
        mentions: ['opus'],
        messageDisposition: 'continue_current',
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.equal(entry.delivery.authorIntentByTarget.opus.requested, 'continue_current');
    assert.equal(entry.delivery.authorIntentByTarget.opus.boundParentInvocationId, 'parent-1');
    assert.equal(entry.delivery.authorIntentByTarget.opus.fallbackReason, undefined);
    assert.deepEqual(
      dependencies.queueProcessor.requestDrain.mock.calls.map((call) => call.arguments),
      [['thread-1']],
    );
    assert.equal(dependencies.queueProcessor.tryAutoAppendExactEntry.mock.calls.length, 0);
  });

  it('routes a composer-selected member through the explicit target field without rewriting visible content', async () => {
    dependencies.router.resolveExplicitTargets.mock.mockImplementation(async (cats) => cats);

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: '正文里不需要补一个 @ 提及', threadId: 'thread-1', mentions: ['codex'] },
    });

    assert.equal(response.statusCode, 202, response.body);
    assert.equal(dependencies.router.resolveTargetsAndIntent.mock.calls.length, 0);
    assert.deepEqual(dependencies.router.resolveExplicitTargets.mock.calls[0].arguments[0], ['codex']);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.targets, ['codex']);
    assert.equal(entry.payload.content, '正文里不需要补一个 @ 提及');
    assert.deepEqual(dependencies.messageStore.append.mock.calls[0].arguments[0].mentions, ['codex']);
  });

  it('rejects an invalid composer-selected identity before admission', async () => {
    dependencies.router.resolveExplicitTargets.mock.mockImplementation(async () => []);

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: 'do not reroute this', threadId: 'thread-1', mentions: ['codex'] },
    });

    assert.equal(response.statusCode, 400, response.body);
    assert.equal(JSON.parse(response.body).code, 'INVALID_EXPLICIT_TARGETS');
    assert.equal(dependencies.invocationQueue.list('thread-1', 'user-1').length, 0);
    assert.equal(dependencies.messageStore.append.mock.calls.length, 0);
  });

  it('admits unmatched prose through ordinary fallback without a warning or detached notice', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async () => ({
      targetCats: [],
      intent: { intent: 'execute' },
      hasMentions: false,
      routing_warnings: [],
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: '@missing-cat please inspect this', threadId: 'thread-1' },
    });

    assert.equal(response.statusCode, 202, response.body);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.targets, ['opus']);
    assert.equal(dependencies.router.resolveConversationTargetsAtAdmission.mock.calls.length, 1);
    assert.equal(entry.payload.content, '@missing-cat please inspect this');
    assert.equal(entry.payload.routingWarnings, undefined);
    const source = dependencies.messageStore.append.mock.calls[0].arguments[0];
    assert.equal(source.content, '@missing-cat please inspect this');
    assert.deepEqual(source.mentions, []);
    assert.equal(source.extra?.routingWarnings, undefined);
    assert.equal(dependencies.queueProcessor.requestDrain.mock.calls.length, 1);
    assert.equal(dependencies.socketManager.broadcastAgentMessage.mock.calls.length, 0);
  });

  it('does not expose direct immediate or force execution on message creation', () => {
    for (const deliveryMode of ['immediate', 'force']) {
      const result = sendMessageSchema.safeParse({ content: 'no direct path', deliveryMode });
      assert.equal(result.success, false, `${deliveryMode} must not be a message-ingress mode`);
    }
  });

  it('deduplicates replay at the Queue boundary without a second source record', async () => {
    const request = {
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'same work',
        threadId: 'thread-1',
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
      },
    };

    const first = await app.inject(request);
    const replay = await app.inject(request);

    assert.equal(first.statusCode, 202, first.body);
    assert.equal(replay.statusCode, 202, replay.body);
    assert.equal(JSON.parse(replay.body).entryId, JSON.parse(first.body).entryId);
    assert.equal(dependencies.invocationQueue.list('thread-1', 'user-1').length, 1);
    assert.equal(dependencies.messageStore.append.mock.calls.length, 1);
  });

  it('replays the originally admitted no-mention target after the conversation fallback changes', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async () => ({
      targetCats: [],
      intent: { intent: 'execute' },
      hasMentions: false,
      routing_warnings: [],
    }));
    let fallbackTarget = 'opus';
    dependencies.router.resolveConversationTargetsAtAdmission = mock.fn(async () => [fallbackTarget]);
    const request = {
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'same no-mention work',
        threadId: 'thread-1',
        idempotencyKey: '22222222-2222-4222-8222-222222222222',
      },
    };

    const first = await app.inject(request);
    fallbackTarget = 'codex';
    const replay = await app.inject(request);

    assert.equal(first.statusCode, 202, first.body);
    assert.equal(replay.statusCode, 202, replay.body);
    assert.equal(dependencies.router.resolveConversationTargetsAtAdmission.mock.calls.length, 1);
    const [entry] = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.deepEqual(entry.targets, ['opus']);
    assert.deepEqual(replay.json().entries, [{ entryId: entry.id, targetCatId: 'opus' }]);
    assert.equal(dependencies.messageStore.append.mock.calls.length, 1);
  });

  it('keeps whisper visibility while routing an idle target through the same Queue', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async () => ({
      targetCats: ['codex'],
      routing_warnings: [],
      intent: { intent: 'execute' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: 'private input',
        threadId: 'thread-1',
        visibility: 'whisper',
        whisperTo: ['codex'],
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    assert.deepEqual(dependencies.invocationQueue.list('thread-1', 'user-1')[0].targets, ['codex']);
    assert.deepEqual(dependencies.messageStore.append.mock.calls[0].arguments[0].whisperTo, ['codex']);
    assert.equal(dependencies.router.routeExecution.mock.calls.length, 0);
  });

  it('keeps an all-idle multi-target input in one source Queue row', async () => {
    dependencies.router.resolveTargetsAndIntent.mock.mockImplementation(async () => ({
      targetCats: ['opus', 'codex'],
      routing_warnings: [],
      intent: { intent: 'execute' },
      hasMentions: true,
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: '@opus @codex inspect', threadId: 'thread-1' },
    });

    assert.equal(response.statusCode, 202, response.body);
    const entries = dependencies.invocationQueue.list('thread-1', 'user-1');
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].targets.toSorted(), ['codex', 'opus']);
    assert.ok(entries.every((entry) => entry.payload.messageId === entries[0].payload.messageId));
    assert.equal(dependencies.invocationRecordStore.create.mock.calls.length, 0);
  });

  it('admits a refs-only Message Bundle into the same Queue ingress', async () => {
    const sourceMessage = {
      id: 'source-message-1',
      threadId: 'source-thread',
      userId: 'user-1',
      from: { kind: 'agent', catId: 'opus' },
      catId: 'opus',
      content: 'private source body',
      mentions: [],
      timestamp: 1000,
    };
    dependencies.messageStore.getById.mock.mockImplementation(async (messageId) =>
      messageId === sourceMessage.id ? sourceMessage : null,
    );
    dependencies.messageStore.getByThreadAfter.mock.mockImplementation(async (threadId) =>
      threadId === sourceMessage.threadId ? [sourceMessage] : [],
    );
    dependencies.threadStore.get.mock.mockImplementation(async (threadId) => ({
      id: threadId,
      title: threadId === 'source-thread' ? 'Source Thread' : 'Target Thread',
      createdBy: 'user-1',
      participants: [],
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: {
        content: '',
        threadId: 'thread-1',
        messageBundle: {
          sourceThreadId: 'source-thread',
          note: 'focus on the decision',
          items: [{ kind: 'message', messageId: sourceMessage.id }],
          targetCats: ['opus'],
        },
      },
    });

    assert.equal(response.statusCode, 202, response.body);
    assert.equal(dependencies.router.resolveTargetsAndIntent.mock.calls.length, 0);
    assert.deepEqual(dependencies.router.resolveExplicitTargets.mock.calls[0].arguments[0], ['opus']);
    const stored = dependencies.messageStore.append.mock.calls[0].arguments[0];
    assert.deepEqual(stored.extra.messageBundle.items, [{ kind: 'message', messageId: sourceMessage.id }]);
    assert.equal(stored.content.includes(sourceMessage.content), false);
    assert.equal(dependencies.router.routeExecution.mock.calls.length, 0);
    const bundleId = response.json().messageBundleId;
    assert.equal(bundleId, 'message-1');
    dependencies.messageStore.getById.mock.mockImplementation(async (id) =>
      id === bundleId ? { id: bundleId, ...stored } : id === sourceMessage.id ? sourceMessage : null,
    );
    const reader = Fastify();
    try {
      await reader.register(messageBundleRoutes, dependencies);
      const read = await reader.inject({
        method: 'GET',
        url: `/api/message-bundles/${bundleId}`,
        headers: { 'x-cat-cafe-user': 'user-1' },
      });
      assert.equal(read.statusCode, 200, read.body);
      const projection = read.json();
      assert.ok(isHydratedMessageBundle(projection), 'the created carrier must hydrate into the shared Web contract');
      assert.deepEqual(projection.items[0].from, sourceMessage.from);
      assert.equal(projection.items[0].readableContent, sourceMessage.content);
      assert.equal('author' in projection.items[0], false);
    } finally {
      await reader.close();
    }
  });

  it('detects magic words against the durable Queue source identity', async () => {
    await app.close();
    const detected = [];
    dependencies = createDependencies({
      magicWordTelemetry: ({ hits, threadId, catId, messageId, ownerUserId }) => {
        detected.push({ hits, threadId, catId, messageId, ownerUserId });
      },
    });
    app = Fastify();
    await app.register(messagesRoutes, dependencies);
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: '这个方案是脚手架', threadId: 'thread-1' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(response.statusCode, 202, response.body);
    assert.equal(detected.length, 1);
    assert.equal(detected[0].messageId, 'message-1');
    assert.equal(detected[0].ownerUserId, 'user-1');
  });

  it('keeps magic-word telemetry off the send path and after the queue update', async () => {
    await app.close();
    const order = [];
    dependencies = createDependencies({
      magicWordTelemetry: () => {
        order.push('telemetry');
      },
      socketManager: {
        broadcastAgentMessage: mock.fn(),
        broadcastToRoom: mock.fn(),
        emitToUser: mock.fn((_userId, event) => {
          if (event === 'queue_updated') order.push('queue_updated');
        }),
      },
    });
    app = Fastify();
    await app.register(messagesRoutes, dependencies);
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: '这个方案是脚手架', threadId: 'thread-1' },
    });

    assert.equal(response.statusCode, 202, response.body);
    // Response-end timing (the 202 must not wait on the sink) is pinned by the slow
    // draft-cleanup case below; here we keep the ordering/inline-write regression.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ['queue_updated', 'telemetry']);
  });
  it('dispatches magic-word telemetry only after the response is sent, even when draft cleanup is slow', async () => {
    await app.close();
    const order = [];
    let releaseDraftCleanup;
    const draftCleanupBlocked = new Promise((resolve) => {
      releaseDraftCleanup = resolve;
    });
    dependencies = createDependencies({
      magicWordTelemetry: () => {
        order.push('telemetry');
      },
      socketManager: {
        broadcastAgentMessage: mock.fn(),
        broadcastToRoom: mock.fn(),
        emitToUser: mock.fn((_userId, event) => {
          if (event === 'queue_updated') order.push('queue_updated');
        }),
      },
    });
    dependencies.messageStore.getOwnerComposerDraft = mock.fn(async () => ({
      revision: 3,
      content: '这个方案是脚手架',
      updatedAt: 0,
    }));
    dependencies.messageStore.clearOwnerComposerDraft = mock.fn(async () => {
      await draftCleanupBlocked;
      return { kind: 'cleared', revision: 4 };
    });
    app = Fastify();
    await app.register(messagesRoutes, dependencies);
    await app.ready();

    const pending = app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'user-1', 'content-type': 'application/json' },
      payload: { content: '这个方案是脚手架', threadId: 'thread-1', composerDraftRevision: 3 },
    });

    try {
      await waitFor(
        () => dependencies.messageStore.clearOwnerComposerDraft.mock.callCount() === 1,
        'the handler to reach the blocked draft cleanup',
      );
      // Event-loop checkpoint: the regressed (timer-based) dispatch must get a chance to
      // run here, otherwise this assertion passes on the old route by arriving too early.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        order.includes('telemetry'),
        false,
        'the event write must not run while the 202 is still pending behind draft cleanup',
      );
    } finally {
      // Always release the fixture: an assertion failure must not leave the handler
      // pending behind a blocked draft cleanup.
      releaseDraftCleanup();
    }

    const response = await pending;
    assert.equal(response.statusCode, 202, response.body);
    await waitFor(() => order.length >= 2, 'the telemetry write after the response');
    assert.deepEqual(order.slice(0, 2), ['queue_updated', 'telemetry']);
  });
  it('keeps the best-effort telemetry write when the client disconnects before the response', async () => {
    await app.close();
    const order = [];
    let releaseDraftCleanup;
    const draftCleanupBlocked = new Promise((resolve) => {
      releaseDraftCleanup = resolve;
    });
    dependencies = createDependencies({
      magicWordTelemetry: () => {
        order.push('telemetry');
      },
    });
    dependencies.messageStore.getOwnerComposerDraft = mock.fn(async () => ({
      revision: 3,
      content: '这个方案是脚手架',
      updatedAt: 0,
    }));
    dependencies.messageStore.clearOwnerComposerDraft = mock.fn(async () => {
      await draftCleanupBlocked;
      return { kind: 'cleared', revision: 4 };
    });
    app = Fastify();
    await app.register(messagesRoutes, dependencies);
    await app.listen({ port: 0, host: '127.0.0.1' });

    const body = JSON.stringify({ content: '这个方案是脚手架', threadId: 'thread-1', composerDraftRevision: 3 });
    const request = httpRequest({
      host: '127.0.0.1',
      port: app.server.address().port,
      path: '/api/messages',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-cat-cafe-user': 'user-1',
      },
    });
    request.on('error', () => {});
    request.end(body);

    // Let the handler reach the blocked draft cleanup, then drop the connection before
    // the 202 can be written.
    await waitFor(
      () => dependencies.messageStore.clearOwnerComposerDraft.mock.callCount() === 1,
      'the handler to reach the blocked draft cleanup',
    );
    request.destroy();
    await waitFor(() => order.length === 1, 'the best-effort write after the disconnect');
    releaseDraftCleanup();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(order, ['telemetry'], 'the queued message must still reach Event Memory on disconnect');
  });
});
