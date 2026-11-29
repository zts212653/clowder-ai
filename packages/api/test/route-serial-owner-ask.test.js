/**
 * Dropped-ball guard wiring for final replies. A reply is already on screen, so nothing can
 * stop it; and only an explicit mention reaches the owner's mailbox (2026-10-10 decision), so
 * nothing is added for the cat. Instead the cat gets a next-turn reminder, and when the owner
 * is not in the thread it is woken once to decide or mention him. Detector coverage lives in
 * `owner-ask-detect.test.js`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const ASK = '两版都画好了。\n\n你点头我就交给小太阳开工。';

function textService(catId, content, tool) {
  return {
    async *invoke() {
      if (tool) {
        yield { type: 'tool_use', catId, toolName: tool.name, toolInput: tool.input, timestamp: Date.now() };
      }
      yield { type: 'text', catId, content, timestamp: Date.now() };
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };
}

function createDeps({ content, history = [], trigger = null, tool = null }) {
  const appendCalls = [];
  const feedbackWrites = [];
  const deliveries = [];
  let invocationSeq = 0;
  let messageSeq = 0;
  const deps = {
    services: { opus: textService('opus', content, tool) },
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: `inv-${++invocationSeq}`, callbackToken: `tok-${invocationSeq}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: {
        async getParticipantsWithActivity() {
          return [];
        },
        async get(threadId) {
          return {
            id: threadId,
            title: 'Test Thread',
            createdBy: 'user1',
            participants: [],
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            projectPath: 'default',
          };
        },
        async consumeMentionRoutingFeedback() {
          return null;
        },
        async setMentionRoutingFeedback(threadId, catId, payload) {
          feedbackWrites.push({ threadId, catId, payload });
        },
        async getVotingState() {
          return null;
        },
        async updateVotingState() {},
        async updateParticipantActivity() {},
      },
      apiUrl: 'http://127.0.0.1:3004',
      ownerAskCorrectionDeliver: async (opts) => {
        deliveries.push(opts);
        return `delivered-${deliveries.length}`;
      },
    },
    messageStore: {
      append: async (msg) => {
        appendCalls.push(msg);
        return { ...msg, id: `msg-${++messageSeq}`, threadId: msg.threadId ?? 'default' };
      },
      getRecent: () => [],
      getMentionsFor: () => [],
      getBefore: () => [],
      getByThread: () => [],
      getByThreadAfter: () => [],
      getByThreadBefore: () => history,
      getById: async (id) => (trigger && trigger.id === id ? trigger : null),
    },
  };
  return { deps, appendCalls, feedbackWrites, deliveries };
}

async function run(content, threadId, setup = {}, options = {}) {
  const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');
  const { deps, appendCalls, feedbackWrites, deliveries } = createDeps({ content, ...setup });
  for await (const _msg of routeSerial(deps, ['opus'], '继续', 'user1', threadId, options)) {
  }
  const reply = appendCalls.find((msg) => msg.from?.catId === 'opus');
  assert.ok(reply, 'the cat reply is persisted');
  const reasons = feedbackWrites.flatMap((write) => write.payload.items.map((item) => item.reason));
  return { reply, reasons, deliveries };
}

describe('route-serial: a final reply that waits for the owner without a mention', () => {
  it('does not add it to the mailbox, reminds the cat, and wakes it once while the owner is away', async () => {
    const { reply, reasons, deliveries } = await run(ASK, 'thread-owner-ask-1');
    assert.ok(!reply.mentionsUser, 'only an explicit mention enters the mailbox');
    assert.ok(reasons.includes('owner_ask_unaddressed'));
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].targetCatId, 'opus');
    assert.equal(deliveries[0].threadId, 'thread-owner-ask-1');
    assert.equal(deliveries[0].source.connector, 'owner-ask-check');
    assert.equal(deliveries[0].ownerAuthProvenance, 'unknown');
    assert.match(deliveries[0].privateContent, /掉球检查/);
    assert.match(deliveries[0].privateContent, /你点头我就交给小太阳开工/);
  });

  it('only reminds the cat when the owner spoke in the thread a few minutes ago', async () => {
    const history = [
      { id: 'h1', from: { kind: 'user', userId: 'user1' }, content: '那就这样', timestamp: Date.now() - 2 * 60 * 1000 },
    ];
    const { reasons, deliveries } = await run(ASK, 'thread-owner-ask-2', { history });
    assert.ok(reasons.includes('owner_ask_unaddressed'));
    assert.equal(deliveries.length, 0);
  });

  it('wakes the cat when the only recent owner message is the instruction that started the turn', async () => {
    const instruction = {
      id: 'human-1',
      from: { kind: 'user', userId: 'user1' },
      content: '把这两版都画出来',
      timestamp: Date.now() - 5000,
    };
    const { deliveries } = await run(
      ASK,
      'thread-owner-ask-8',
      { history: [instruction] },
      { currentUserMessageId: 'human-1' },
    );
    assert.equal(deliveries.length, 1);
  });

  it('leaves the text alone when this turn already opened an approval card', async () => {
    const { reasons, deliveries } = await run(
      '开线卡已经发出。\n\n我开了一张执行线程的提议卡，请你批准。',
      'thread-owner-ask-9',
      {
        tool: { name: 'cat_cafe_propose_thread', input: { title: '执行线程' } },
      },
    );
    assert.equal(reasons.includes('owner_ask_unaddressed'), false);
    assert.equal(deliveries.length, 0);
  });

  it('ignores a standalone paw-feel line at the end and still catches and excerpts a real ask above it', async () => {
    const falsePositive = await run(
      '这条不用你做什么，掉球检查报错了。\n\n' +
        '[爪感差: 掉球检查把「以后会单独 @ 你」这种说明当成在等co-creator，连着三轮误报，每轮都逼猫多发一条消息]\n\n' +
        '[宪宪/Opus 5.5🐾]',
      'thread-owner-ask-paw-feel-1',
    );
    assert.equal(falsePositive.reasons.includes('owner_ask_unaddressed'), false);
    assert.equal(falsePositive.deliveries.length, 0);

    const realAskAbovePawFeel = await run(
      '两版都画好了。\n\n你点头我就交给小太阳开工。\n\n[爪感差: 工具输出偏慢]\n\n[宪宪/Opus 5.5🐾]',
      'thread-owner-ask-paw-feel-2',
    );
    assert.equal(realAskAbovePawFeel.reasons.includes('owner_ask_unaddressed'), true);
    assert.equal(realAskAbovePawFeel.deliveries.length, 1);
    assert.match(realAskAbovePawFeel.deliveries[0].privateContent, /你点头我就交给小太阳开工/);
    assert.doesNotMatch(realAskAbovePawFeel.deliveries[0].privateContent, /工具输出偏慢/);
  });

  it('does not ask for another correction from the correction turn itself', async () => {
    const trigger = {
      id: 'check-1',
      from: { kind: 'system', service: 'owner-ask-check' },
      source: { connector: 'owner-ask-check', label: '掉球检查' },
      content: '上一条在等你决定或动手，但没有 @ 你。',
      timestamp: Date.now() - 1000,
    };
    const { reasons, deliveries } = await run(
      ASK,
      'thread-owner-ask-3',
      { trigger },
      { currentUserMessageId: 'check-1' },
    );
    assert.equal(reasons.includes('owner_ask_unaddressed'), false);
    assert.equal(deliveries.length, 0);
  });

  it('does not ask for another correction when woken via a2aTriggerMessageId pointing at owner-ask-check', async () => {
    const checkTrigger = {
      id: 'check-a2a-1',
      from: { kind: 'system', service: 'owner-ask-check' },
      source: { connector: 'owner-ask-check', label: '掉球检查' },
      content: '上一条在等你决定或动手，但没有 @ 你。',
      timestamp: Date.now() - 1000,
    };
    const humanMessage = {
      id: 'human-earlier',
      from: { kind: 'user', userId: 'user1' },
      content: '查一下状态',
      timestamp: Date.now() - 60_000,
    };
    const { reasons: a2aOnlyReasons, deliveries: a2aOnlyDeliveries } = await run(
      ASK,
      'thread-owner-ask-a2a-1',
      { trigger: checkTrigger },
      { a2aTriggerMessageId: 'check-a2a-1' },
    );
    assert.equal(a2aOnlyReasons.includes('owner_ask_unaddressed'), false);
    assert.equal(a2aOnlyDeliveries.length, 0);

    const { reasons: mixedReasons, deliveries: mixedDeliveries } = await run(
      ASK,
      'thread-owner-ask-a2a-2',
      { trigger: checkTrigger, history: [humanMessage] },
      { currentUserMessageId: 'human-earlier', a2aTriggerMessageId: 'check-a2a-1' },
    );
    assert.equal(mixedReasons.includes('owner_ask_unaddressed'), false);
    assert.equal(mixedDeliveries.length, 0);
  });

  it('still wakes the cat once when woken via a2aTriggerMessageId from an ordinary cat message', async () => {
    const catTrigger = {
      id: 'cat-msg-1',
      from: { kind: 'agent', catId: 'codex' },
      content: '@opus 帮我看下这个改动。',
      timestamp: Date.now() - 1000,
    };
    const { reasons, deliveries } = await run(
      ASK,
      'thread-owner-ask-a2a-3',
      { trigger: catTrigger },
      { a2aTriggerMessageId: 'cat-msg-1' },
    );
    assert.equal(reasons.includes('owner_ask_unaddressed'), true);
    assert.equal(deliveries.length, 1);
  });

  it('stops after one hop when owner-ask-check delivers its real private_input wake through QueueProcessor', async () => {
    const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');
    const { InvocationQueue } = await import('../dist/domains/cats/services/agents/invocation/InvocationQueue.js');
    const { PersistedQueueDelivery } = await import(
      '../dist/domains/cats/services/agents/invocation/PersistedQueueDelivery.js'
    );
    const { QueueProcessor } = await import('../dist/domains/cats/services/agents/invocation/QueueProcessor.js');
    const { CallerDispatchObservationRegistry } = await import(
      '../dist/domains/cats/services/agents/invocation/CallerDispatchObservationRegistry.js'
    );
    const { InvocationTracker } = await import('../dist/domains/cats/services/agents/invocation/InvocationTracker.js');
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { createDeliverFn } = await import('../dist/infrastructure/scheduler/delivery.js');

    const threadId = 'thread-owner-ask-e2e';
    const userId = 'user1';
    const messageStore = new MessageStore();
    let processor;
    const queue = new InvocationQueue(undefined, {
      onAdmitted: ({ threadId: admittedThreadId }) => {
        void processor.requestDrain(admittedThreadId);
      },
    });
    const tracker = new InvocationTracker();
    const socketManager = {
      broadcastAgentMessage() {},
      broadcastToRoom() {},
      emitToUser() {},
    };
    const persistedQueueDelivery = new PersistedQueueDelivery({
      messages: messageStore,
      queue,
      progress: async () => {
        void processor.requestDrain(threadId);
        return 'started';
      },
    });
    const schedulerDeliver = createDeliverFn({
      messageStore,
      socketManager,
      persistedQueueDelivery,
    });

    const feedbackWrites = [];
    let invocations = 0;
    let invocationSeq = 0;
    const strategyDeps = {
      services: {
        opus: {
          async *invoke() {
            invocations += 1;
            const content = invocations <= 6 ? ASK : '已停止。';
            yield { type: 'text', catId: 'opus', content, timestamp: Date.now() };
            yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          },
        },
      },
      invocationDeps: {
        registry: {
          create: () => ({ invocationId: `inv-${++invocationSeq}`, callbackToken: `tok-${invocationSeq}` }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => null,
          getOrCreate: async () => ({}),
          resolveWorkingDirectory: () => '/tmp/test',
        },
        threadStore: {
          async getParticipantsWithActivity() {
            return [];
          },
          async get(id) {
            return {
              id,
              title: 'Test Thread',
              createdBy: userId,
              participants: [],
              createdAt: Date.now(),
              lastActiveAt: Date.now(),
              projectPath: 'default',
            };
          },
          async consumeMentionRoutingFeedback() {
            return null;
          },
          async setMentionRoutingFeedback(tid, catId, payload) {
            feedbackWrites.push({ invocation: invocations, threadId: tid, catId, payload });
          },
          async getVotingState() {
            return null;
          },
          async updateVotingState() {},
          async updateParticipantActivity() {},
        },
        apiUrl: 'http://127.0.0.1:3004',
        ownerAskCorrectionDeliver: schedulerDeliver,
      },
      messageStore,
    };

    const records = new Map();
    let recordSeq = 0;
    const invocationRecordStore = {
      async create(input) {
        const id = `rec-${++recordSeq}`;
        records.set(id, { id, ...input, status: 'queued', createdAt: Date.now(), updatedAt: Date.now() });
        return { outcome: 'created', invocationId: id };
      },
      async get(id) {
        return records.get(id) ?? null;
      },
      async update(id, patch) {
        const current = records.get(id);
        if (!current) return null;
        if (patch.expectedStatus && current.status !== patch.expectedStatus) return null;
        const { expectedStatus: _expectedStatus, ...changes } = patch;
        const next = { ...current, ...changes, updatedAt: Date.now() };
        records.set(id, next);
        return next;
      },
    };

    const router = {
      resolveExplicitTargets: async (targetCats) => [...targetCats],
      resolveConversationTargetsAtAdmission: async (targetCats) => (targetCats.length > 0 ? [...targetCats] : ['opus']),
      async *routeExecution(uid, message, tid, userMessageId, targetCats, _intent, options) {
        yield* routeSerial(strategyDeps, targetCats, message, uid, tid, {
          ...options,
          currentUserMessageId: userMessageId ?? undefined,
        });
      },
      ackCollectedCursors: async () => {},
    };

    processor = new QueueProcessor(
      {
        queue,
        invocationTracker: tracker,
        invocationRecordStore,
        router,
        socketManager,
        messageStore,
        callerDispatchObservationRegistry: new CallerDispatchObservationRegistry(),
        log: { info() {}, warn() {}, error() {} },
      },
      { retryDeferral: { baseDelayMs: 60_000 } },
    );

    const waitUntilIdle = async (minInvocations) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const settled =
          invocations >= minInvocations &&
          queue.list(threadId, userId).length === 0 &&
          !tracker.has(threadId, 'opus') &&
          !processor.hasProcessingSlotReservation(threadId, 'opus');
        if (settled) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(
        `timed out waiting for QueueProcessor settle (invocations=${invocations}, queued=${queue.list(threadId, userId).length})`,
      );
    };

    await persistedQueueDelivery.deliver({
      ownerUserId: userId,
      threadId,
      targetCatId: 'opus',
      idempotencyKey: 'initial-cat-handoff',
      content: '@opus PR 已经合入，请你同步给co-creator。',
      from: { kind: 'agent', catId: 'codex' },
      ownerAuthProvenance: 'unknown',
    });

    await waitUntilIdle(2);

    const ownerAskNotices = messageStore
      .getByThread(threadId)
      .filter((msg) => msg.source?.connector === 'owner-ask-check');
    assert.equal(invocations, 2, 'must run only the original turn plus one correction turn');
    assert.equal(ownerAskNotices.length, 1, 'must post only one owner-ask-check notice');
    assert.equal(
      feedbackWrites.filter((write) => write.invocation === 2).length,
      0,
      'correction turn must not write another owner_ask_unaddressed feedback',
    );

    // A later ordinary turn in the same thread must still be checked once.
    await persistedQueueDelivery.deliver({
      ownerUserId: userId,
      threadId,
      targetCatId: 'opus',
      idempotencyKey: 'later-cat-handoff',
      content: '@opus 第二个修复也合入了，请你同步给co-creator。',
      from: { kind: 'agent', catId: 'codex' },
      ownerAuthProvenance: 'unknown',
    });

    await waitUntilIdle(4);

    const allOwnerAskNotices = messageStore
      .getByThread(threadId)
      .filter((msg) => msg.source?.connector === 'owner-ask-check');
    assert.equal(invocations, 4, 'a later ordinary turn still gets exactly one correction hop');
    assert.equal(allOwnerAskNotices.length, 2, 'must post one notice per ordinary unaddressed ask');
    assert.equal(
      feedbackWrites.filter((write) => write.invocation === 4).length,
      0,
      'the second correction turn must also skip owner_ask_unaddressed feedback',
    );
  });

  it('requestOwnerAskCorrection honors both explicit isCorrectionTurn and system owner-ask-check trigger messages', async () => {
    const { requestOwnerAskCorrection } = await import(
      '../dist/domains/cats/services/agents/routing/owner-ask-correction.js'
    );
    let deliverCalls = 0;
    const deps = {
      messages: {
        getById: async (id) =>
          id === 'sys-check-only'
            ? {
                id: 'sys-check-only',
                from: { kind: 'system', service: 'owner-ask-check' },
                content: '上一条在等你决定或动手。',
                timestamp: Date.now() - 1000,
              }
            : null,
        getByThreadBefore: async () => [],
      },
      deliver: async () => {
        deliverCalls += 1;
        return `delivered-${deliverCalls}`;
      },
    };

    const byFlag = await requestOwnerAskCorrection(deps, {
      userId: 'user1',
      threadId: 'thread-direct-check',
      catId: 'opus',
      askMessageId: 'ask-1',
      answeredAt: Date.now(),
      isCorrectionTurn: true,
      excerpt: '你点头我就合入。',
    });
    assert.deepEqual(byFlag, { outcome: 'correction_turn' });

    const byFromService = await requestOwnerAskCorrection(deps, {
      userId: 'user1',
      threadId: 'thread-direct-check',
      catId: 'opus',
      askMessageId: 'ask-2',
      answeredAt: Date.now(),
      triggerMessageId: 'sys-check-only',
      excerpt: '你点头我就合入。',
    });
    assert.deepEqual(byFromService, { outcome: 'correction_turn' });
    assert.equal(deliverCalls, 0);
  });

  it('wakes the cat for an interactive card left in the reply', async () => {
    const card = {
      id: 'pick-2',
      kind: 'interactive',
      v: 1,
      interactiveType: 'select',
      title: '用哪一张？',
      options: [
        { id: 'a', label: '第一张' },
        { id: 'b', label: '第二张' },
      ],
    };
    const content = `两张形象图在卡里。\n\n\`\`\`cc_rich\n${JSON.stringify({ v: 1, blocks: [card] })}\n\`\`\``;
    const { reply, deliveries } = await run(content, 'thread-owner-ask-4');
    assert.equal(reply.extra?.rich?.blocks?.[0]?.kind, 'interactive');
    assert.equal(deliveries.length, 1);
  });
});

describe('route-serial: replies the guard leaves alone', () => {
  it('an explicit line-start mention goes to the mailbox as before', async () => {
    const { reply, reasons, deliveries } = await run(
      '测试通过。\n\n@co-creator\n你点头我就合入。',
      'thread-owner-ask-5',
    );
    assert.equal(reply.mentionsUser, true);
    assert.equal(reasons.includes('owner_ask_unaddressed'), false);
    assert.equal(deliveries.length, 0);
  });

  it('a reply routed to a cat stays with that cat', async () => {
    const { reply, reasons, deliveries } = await run(
      '@codex\n等co-creator点头之后，请把三样接进样机。',
      'thread-owner-ask-6',
    );
    assert.ok(!reply.mentionsUser);
    assert.equal(reasons.includes('owner_ask_unaddressed'), false);
    assert.equal(deliveries.length, 0);
  });

  it('an ordinary report', async () => {
    const { reasons, deliveries } = await run('测试全部通过，已经合入。', 'thread-owner-ask-7');
    assert.equal(reasons.includes('owner_ask_unaddressed'), false);
    assert.equal(deliveries.length, 0);
  });
});
