/**
 * End-to-end integration test for Catball (猫猫球) propose_thread confirmation auto-wake (Issue #2460).
 *
 * Mounts REAL conciergeRoutes + REAL messagesRoutes + REAL InvocationQueue + ThreadStore + MessageStore
 * so the full flow (reply validator -> confirm -> thread creation -> initial message -> queue wake)
 * is exercised without stubbing POST /api/messages.
 */

import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { InvocationQueue } from '../../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { InvocationTracker } from '../../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../../../dist/domains/concierge/ConciergeConfigStore.js';
import { MemoryConciergeConfirmationStore } from '../../../dist/domains/concierge/ConciergeConfirmationStore.js';
import { MemoryConciergeInvestigationJobStore } from '../../../dist/domains/concierge/ConciergeInvestigationJobStore.js';
import { MemoryConciergeRelayStore } from '../../../dist/domains/concierge/ConciergeRelayStore.js';
import { ConciergeThreadService } from '../../../dist/domains/concierge/ConciergeThreadService.js';
import { MemoryConciergeTriagePlanStore } from '../../../dist/domains/concierge/ConciergeTriagePlanStore.js';
import { extractTriagePlanActions } from '../../../dist/domains/concierge/concierge-reply-validator.js';
import { conciergeRoutes } from '../../../dist/routes/concierge.js';
import { messagesRoutes } from '../../../dist/routes/messages.js';
import { fixtureSupportsLiveCarrier } from '../../helpers/companion-configuration-fixture.js';

const USER_ID = 'issue-2460-user';
const USER_HEADERS = { 'x-cat-cafe-user': USER_ID, 'content-type': 'application/json' };

async function buildIntegratedApp(t, opts = {}) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'concierge-2460-'));
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const conciergeConfigStore = new MemoryConciergeConfigStore();
  const conciergeThreadService = new ConciergeThreadService({ threadStore });
  const conciergeRelayStore = new MemoryConciergeRelayStore();
  const conciergeConfirmationStore = new MemoryConciergeConfirmationStore();
  const conciergeTriagePlanStore = new MemoryConciergeTriagePlanStore();
  const conciergeInvestigationJobStore = new MemoryConciergeInvestigationJobStore();
  const tracker = new InvocationTracker();
  const registry = new InvocationRegistry();

  const wokenEntries = [];
  const emittedEvents = [];
  let shouldRejectQueueFull = Boolean(opts.failFirstWithQueueFull);

  const queue = new InvocationQueue(undefined, {
    projectRoot,
    invocationTracker: tracker,
    resolveTargets: async (targets) => (targets.length ? [...targets] : ['opus']),
    onAdmitted: ({ entries, message }) => {
      wokenEntries.push({ entries, message });
    },
  });

  if (shouldRejectQueueFull) {
    const originalSend = queue.send.bind(queue);
    queue.send = async (...args) => {
      if (shouldRejectQueueFull) {
        shouldRejectQueueFull = false;
        return { outcome: 'full', entry: null, message: null };
      }
      return originalSend(...args);
    };
  }

  const router = {
    resolveExplicitTargets: async (cats) => [...cats],
    previewTargets: async (_content, previewOpts) => ({
      targetCats: previewOpts.explicitTargetCats ? [...previewOpts.explicitTargetCats] : ['opus'],
      reason: { kind: previewOpts.explicitTargetCats ? 'current_message_mentions' : 'default_cat' },
    }),
    resolveTargetsAndIntent: async () => ({
      targetCats: ['opus'],
      intent: { intent: 'execute' },
      hasMentions: false,
      routing_warnings: [],
    }),
    resolveConversationTargetsAtAdmission: async (cats) => (cats.length ? [...cats] : ['opus']),
  };

  const socketManager = {
    broadcastToRoom(room, event, payload) {
      emittedEvents.push({ scope: 'room', room, event, payload });
    },
    emitToUser(userId, event, payload) {
      emittedEvents.push({ scope: 'user', userId, event, payload });
    },
    broadcastAgentMessage() {},
  };

  const app = Fastify();
  t.after(() => app.close());

  await app.register(messagesRoutes, {
    registry,
    messageStore,
    threadStore,
    invocationQueue: queue,
    invocationTracker: tracker,
    router,
    socketManager,
  });

  await app.register(conciergeRoutes, {
    supportsLiveCarrier: fixtureSupportsLiveCarrier,
    conciergeConfigStore,
    conciergeThreadService,
    conciergeRelayStore,
    conciergeConfirmationStore,
    conciergeTriagePlanStore,
    conciergeInvestigationJobStore,
    messageStore,
    socketManager,
  });

  return {
    app,
    threadStore,
    messageStore,
    conciergeThreadService,
    conciergeTriagePlanStore,
    wokenEntries,
    emittedEvents,
  };
}

describe('Catball propose_thread confirmation auto-wake integration (Issue #2460)', () => {
  it('extracts assignee from Catball reply, creates new thread, persists initial task prompt, and wakes target cat in InvocationQueue', async (t) => {
    const {
      app,
      threadStore,
      messageStore,
      conciergeThreadService,
      conciergeTriagePlanStore,
      wokenEntries,
      emittedEvents,
    } = await buildIntegratedApp(t);

    const conciergeThreadId = await conciergeThreadService.getOrCreate(USER_ID);
    const dutyReply = `好的，帮你开一个新群聊交给砚砚处理：

<!-- triage-plan -->
**意图**: propose_thread
**目标**: 修复登录 502 超时
**目标猫**: @砚砚
**原文**: 帮我新建一个任务，修复登录接口 502 超时：
- 先查 nginx timeout 配置
- 再检查 Redis 连接池
**操作**: 新建任务群聊并唤醒砚砚开始排查
<!-- /triage-plan -->`;

    const actions = await extractTriagePlanActions(dutyReply, [], {
      triagePlanStore: conciergeTriagePlanStore,
      userId: USER_ID,
      sourceMessageId: 'msg-catball-user-1',
      targetCatsResolverDeps: { messageStore, threadStore },
    });
    assert.strictEqual(actions.length, 2);
    const planId = actions[0].payload.planId;
    assert.ok(planId);
    assert.deepStrictEqual(actions[0].payload.targetCats, ['codex']);

    const confirmRes = await app.inject({
      method: 'POST',
      url: `/api/concierge/triage/${planId}/confirm`,
      headers: USER_HEADERS,
      payload: { targetCats: actions[0].payload.targetCats },
    });
    assert.strictEqual(confirmRes.statusCode, 200, confirmRes.body);
    const confirmBody = JSON.parse(confirmRes.body);
    assert.strictEqual(confirmBody.status, 'completed');
    assert.ok(confirmBody.threadId);
    assert.ok(confirmBody.initialMessageId);
    assert.deepStrictEqual(confirmBody.targetCats, ['codex']);

    // 1. Thread exists with preferredCats & participant admitted
    const newThread = await threadStore.get(confirmBody.threadId);
    assert.ok(newThread, 'new thread must exist');
    assert.strictEqual(newThread.title, '修复登录 502 超时');
    assert.deepStrictEqual(newThread.preferredCats, ['codex']);
    assert.ok(newThread.participants.includes('codex'), 'target cat must be admitted as thread participant');

    // 2. Initial task message exists in MessageStore with complete task context
    const threadMessages = await messageStore.getByThread(confirmBody.threadId, 20, USER_ID, {
      includeQueuedUserMessages: true,
    });
    assert.strictEqual(threadMessages.length, 1);
    assert.strictEqual(threadMessages[0].id, confirmBody.initialMessageId);
    assert.ok(threadMessages[0].content.includes('修复登录 502 超时'));
    assert.ok(threadMessages[0].content.includes('先查 nginx timeout 配置'));
    assert.ok(threadMessages[0].content.includes('再检查 Redis 连接池'));
    assert.ok(threadMessages[0].content.includes(conciergeThreadId));

    // 3. InvocationQueue actually admitted a wake entry targeting codex
    assert.strictEqual(wokenEntries.length, 1, 'InvocationQueue must wake target cat automatically');
    assert.deepStrictEqual(wokenEntries[0].entries[0].targets, ['codex']);
    assert.strictEqual(wokenEntries[0].message.id, confirmBody.initialMessageId);

    // 4. Sidebar notified of new thread
    assert.ok(
      emittedEvents.some((e) => e.event === 'thread_created' && e.payload?.id === confirmBody.threadId),
      'socketManager should emit thread_created to the owner',
    );
  });

  it('recovers cleanly from queue-full dispatch failure on retry without duplicate thread or duplicate message', async (t) => {
    const { app, threadStore, messageStore, conciergeTriagePlanStore, wokenEntries } = await buildIntegratedApp(t, {
      failFirstWithQueueFull: true,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/concierge/triage',
      headers: USER_HEADERS,
      payload: {
        sourceMessageId: 'msg-catball-retry',
        originalText: '排查队列拥堵问题',
        intent: 'propose_thread',
        target: { query: '队列拥堵排查', targetCats: ['codex'] },
      },
    });
    const { planId } = JSON.parse(createRes.body);

    // First confirm hits queue full (429 from real messagesRoutes) -> 502 with failure reason & retry path
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/concierge/triage/${planId}/confirm`,
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.strictEqual(failRes.statusCode, 502, failRes.body);
    const failBody = JSON.parse(failRes.body);
    assert.strictEqual(failBody.status, 'failed');
    assert.strictEqual(failBody.retryable, true);
    assert.ok(failBody.threadId);
    assert.strictEqual(wokenEntries.length, 0);

    // Retry succeeds using exact same threadId and wakes codex once
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/concierge/triage/${planId}/confirm`,
      headers: { 'x-cat-cafe-user': USER_ID },
    });
    assert.strictEqual(retryRes.statusCode, 200, retryRes.body);
    const retryBody = JSON.parse(retryRes.body);
    assert.strictEqual(retryBody.threadId, failBody.threadId);
    assert.strictEqual(wokenEntries.length, 1);
    assert.deepStrictEqual(wokenEntries[0].entries[0].targets, ['codex']);

    const threads = await threadStore.list(USER_ID);
    assert.strictEqual(threads.length, 1, 'no duplicate thread after retry');
    const msgs = await messageStore.getByThread(retryBody.threadId, 20, USER_ID, {
      includeQueuedUserMessages: true,
    });
    assert.strictEqual(msgs.length, 1, 'no duplicate initial message after retry');
    assert.strictEqual((await conciergeTriagePlanStore.get(planId)).status, 'completed');
  });
});
