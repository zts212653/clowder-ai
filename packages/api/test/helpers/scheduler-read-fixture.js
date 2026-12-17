import assert from 'node:assert/strict';
import Fastify from 'fastify';
import './setup-cat-registry.js';
import { registerCallbackMemoryRoutes } from '../../.tmp/integration-tests/routes/callback-memory-routes.mjs';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationRegistry } from '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { PersistedQueueDelivery } from '../../dist/domains/cats/services/agents/invocation/PersistedQueueDelivery.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { TaskStore } from '../../dist/domains/cats/services/stores/ports/TaskStore.js';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { createDeliverFn } from '../../dist/infrastructure/scheduler/delivery.js';
import { reportAlphaFailures } from '../../dist/infrastructure/scheduler/templates/alpha-browser-reporting.js';
import { notifyAlphaRepair } from '../../dist/infrastructure/scheduler/templates/alpha-repair-notification.js';
import { reminderTemplate } from '../../dist/infrastructure/scheduler/templates/reminder.js';
import { callbacksRoutes } from '../../dist/routes/callbacks.js';
import { createMessageSearchPluginProvider } from '../../dist/routes/memory/message-search-provider.js';
import { fixture as alphaFixture } from './alpha-browser-template-fixture.js';

export const OWNER = 'scheduler-read-owner';
export const CAT = 'opus';

/** Real publishers, Queue admission, stores and callback authentication; no native execution or inference. */
export async function schedulerReadFixture(t) {
  const messages = new MessageStore(),
    threads = new ThreadStore(),
    tasks = new TaskStore();
  const thread = threads.create(OWNER, 'Scheduler source');
  const caller = threads.create(OWNER, 'Exact-read caller');
  const registry = new InvocationRegistry(),
    queue = new InvocationQueue();
  const stats = { reads: 0, adoptions: 0 };
  const delivery = new PersistedQueueDelivery({ messages, queue, progress: async () => 'owned_deferred_busy' });
  const deliver = createDeliverFn({
    messageStore: messages,
    persistedQueueDelivery: delivery,
    socketManager: { broadcastToRoom() {}, emitToUser() {} },
  });
  const answer = messages.append({
    from: { kind: 'user', userId: OWNER },
    userId: OWNER,
    threadId: thread.id,
    content: 'The piano was discussed earlier.',
    mentions: [],
    timestamp: Date.now() - 1000,
  });
  let duringSearch = () => {};
  const messageSearchService = createMessageSearchPluginProvider(
    {
      async attempt({ operation, input }, caller) {
        assert.equal(operation, 'search.messages');
        stats.reads++;
        await duringSearch();
        const results =
          answer.id === caller.originTriggerMessageId
            ? []
            : [
                {
                  threadId: thread.id,
                  messageId: answer.id,
                  threadTitle: 'Scheduler source',
                  speaker: 'user',
                  timestamp: answer.timestamp,
                  timelineOrderAt: answer.timestamp,
                  contentRevision: 'r1',
                  snippet: { text: answer.content, start: 0, end: answer.content.length, source: 'body' },
                  highlights: [],
                  match: 'lexical',
                  publiclyQuotable: true,
                },
              ];
        return {
          status: 'returned',
          value: {
            searchId: 'scheduler-read-fixture',
            query: input.query,
            results,
            meta: {
              scope: input.threadId ? 'thread' : 'global',
              threadId: input.threadId,
              sort: input.sort,
              requestedMode: input.mode,
              effectiveMode: 'lexical',
              degraded: false,
              partial: true,
              hasMore: false,
              candidateLimit: 2000,
              semanticCandidatesLimited: false,
              sourceCoverage: 'unknown',
              freshness: 'unknown',
              resultKind: 'sources',
              response: { budgetChars: 24000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
            },
          },
        };
      },
    },
    { threadStore: threads, messageStore: messages },
  );
  const app = Fastify();
  t.after(() => app.close());
  await app.register(callbacksRoutes, {
    registry,
    messageStore: messages,
    threadStore: threads,
    invocationQueue: queue,
    registerContributions: (scope) =>
      registerCallbackMemoryRoutes(scope, { registry, messageSearchService, threadStore: threads }),
    queueProcessor: {
      adoptExposedQueuedEntries: async () => {
        stats.adoptions++;
        return { outcome: 'rejected' };
      },
    },
    socketManager: { broadcastAgentMessage() {}, getMessages: () => [] },
    markerQueue: { submit: async () => ({}), list: async () => [], transition: async () => {} },
  });
  async function auth(source, user = OWNER, cat = CAT) {
    const invocation = await registry.create(
      user,
      cat,
      source?.threadId ?? caller.id,
      undefined,
      undefined,
      undefined,
      source?.id,
    );
    return { 'x-invocation-id': invocation.invocationId, 'x-callback-token': invocation.callbackToken };
  }
  const readHeaders = await auth();
  async function publish(producer = 'repair', dispatched = true) {
    const options = { ownerUserId: OWNER, messages, queue, tasks };
    if (producer === 'repair') {
      const task = tasks.create({
        threadId: thread.id,
        userId: OWNER,
        createdBy: 'system',
        title: 'Synthetic Alpha repair',
        ownerCatId: CAT,
      });
      await notifyAlphaRepair(options, { deliver }, task, CAT);
    } else if (producer === 'reminder' || producer === 'managed-hold') {
      const managed = producer === 'managed-hold';
      const spec = reminderTemplate.createSpec(
        `${managed ? 'hold-ball' : 'dyn'}-synthetic-${messages.getByThread(thread.id).length}`,
        {
          trigger: { type: 'once', fireAt: Date.now() },
          params: {
            message: 'Ordinary owner reminder',
            triggerUserId: OWNER,
            targetCatId: CAT,
            ...(managed ? { holdLifecycle: { mode: 'timer' } } : {}),
          },
          deliveryThreadId: thread.id,
        },
      );
      const admission = await spec.admission.gate({ taskId: spec.id, lastRunAt: null, tickCount: 1 });
      assert.equal(admission.run, true);
      await spec.run.execute(admission.workItems[0].signal, admission.workItems[0].subjectKey, {
        occurrenceId: `synthetic-${Date.now()}`,
        assignedCatId: CAT,
        deliver,
      });
    } else {
      const f = alphaFixture(),
        drafts = await f.runtime.alphaBrowserFailureTasks();
      await reportAlphaFailures(
        { ...f.options, ...options, resolveCat: (id) => (id === CAT ? id : null) },
        { alphaBrowserFailureTasks: async () => drafts.map((d) => ({ ...d, ownerCatId: CAT })) },
        'synthetic-subscription',
        thread.id,
        CAT,
        { deliver },
        {},
      );
    }
    const entry = queue.list(thread.id, OWNER).at(-1);
    assert.ok(entry?.payload?.messageId, 'the actual producer admitted a durable conversation input');
    const message = messages.getById(entry.payload.messageId);
    if (dispatched) {
      dispatch(message);
      await queue.terminalizeEntryDurable(thread.id, OWNER, entry.id);
    }
    return messages.getById(message.id);
  }
  function dispatch(message) {
    const response = messages.append({
      from: { kind: 'agent', catId: CAT },
      userId: OWNER,
      threadId: message.threadId,
      content: 'Synthetic native response',
      mentions: [],
      timestamp: Date.now(),
    });
    const result = messages.advanceLifecycleInputDispatch(message.id, {
      orderKey: message.lifecycle.orderKey,
      targetId: CAT,
      phase: 'dispatched',
      statusMessageId: response.id,
      dispatchedAt: Date.now(),
    });
    assert.equal(result.kind, 'applied');
    messages.markDelivered(message.id, Date.now());
  }
  const read = (message, mode = 'full', extra = '') =>
    app.inject({
      url: `/api/callbacks/get-message?messageId=${message.id}&mode=${mode}${extra}`,
      headers: readHeaders,
    });
  const search = (headers, extra = '') =>
    app.inject({ headers, url: `/api/callbacks/search-evidence?q=piano&resultUnit=message&mode=lexical${extra}` });
  return {
    app,
    messages,
    threads,
    tasks,
    thread,
    caller,
    registry,
    queue,
    stats,
    answer,
    publish,
    dispatch,
    deliver,
    auth,
    read,
    readHeaders,
    search,
    setDuringSearch: (f) => {
      duringSearch = f;
    },
  };
}
