import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { InvocationTracker } from '../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { messagesRoutes } from '../../dist/routes/messages.js';
import { tasksRoutes } from '../../dist/routes/tasks.js';
import {
  F163_TEST_OWNER_USER_ID,
  f163OwnerHeaders,
  installF163AdminTestSessionHook,
  restoreDefaultOwnerUserId,
  useF163TestOwner,
} from './f163-admin-auth.js';
import { taskNativeCallbackFixture } from './task-native-callback-fixture.js';

export const DECLARED_ISOLATION = {
  newWorkspaceRoot: '/fixture/recovered-design',
  oldWorkspaceRoots: ['/fixture/original-design'],
  snapshotRef: 'fixture:accepted-design-snapshot',
};

export async function seedInterruptedHandoff(t, { exitConfirmed = true } = {}) {
  const f = await taskNativeCallbackFixture(t);
  const originalOwner = process.env.DEFAULT_OWNER_USER_ID;
  useF163TestOwner();
  t.after(() => restoreDefaultOwnerUserId(originalOwner));
  const userId = F163_TEST_OWNER_USER_ID;
  const { id: threadId } = await f.threads.create(userId, 'Original design', '/fixture/original-design');
  const headers = f163OwnerHeaders();
  const original = f.messages.append({
    from: { kind: 'user', userId },
    userId,
    threadId,
    content: 'Continue from the accepted design and keep the original discussion.',
    mentions: ['codex'],
    timestamp: Date.now(),
  });
  const task = f.tasks.create({
    threadId,
    title: 'Continue the accepted design',
    why: 'The original discussion contains the requirements',
    ownerCatId: 'codex',
    createdBy: 'codex',
    userId,
    sourceMessageId: original.id,
  });
  const actor = { catId: 'codex', userId, threadId, invocationId: 'interrupted-design-child' };
  const assignment = await f.handoffs.prepare({
    actor,
    taskId: task.id,
    expectedOwnerRevision: 0,
    targetCatId: 'codex',
    targetThreadId: threadId,
  });
  const previous = f.messages.append({
    from: { kind: 'agent', catId: 'codex' },
    userId,
    threadId,
    content: 'Working on the accepted design',
    mentions: ['codex'],
    timestamp: Date.now(),
    origin: 'callback',
    extra: { taskHandoff: assignment },
  });
  const parentInvocationId = 'interrupted-design-parent';
  f.turns.createRunning({
    ...actor,
    parentInvocationId,
    startedAt: 1,
    executionKind: 'ordinary',
    providerLifecycleTracked: true,
  });
  await f.handoffs.start(previous.id, actor, parentInvocationId);
  assert.equal(f.turns.markProviderStarted(actor.invocationId, 2), true);
  f.turns.interruptRunningBefore(10, { endedAt: 10, terminalReason: 'process_restart' });
  if (exitConfirmed) await f.turns.recordProviderTeardown(actor.invocationId, 11);
  const oldExecution = structuredClone(f.turns.get(actor.invocationId));
  assert.equal(oldExecution.providerTeardownAt, exitConfirmed ? 11 : undefined);
  const executionRef = structuredClone(f.tasks.get(task.id).executionRef);
  return { f, userId, threadId, headers, original, previous, task, actor, oldExecution, executionRef };
}

/** The real product routes plus the ordinary Queue processor that drains what they admit. */
export async function mountRecoveryApp(t, f, taskId) {
  const starts = [];
  const bindings = [];
  const routedSources = [];
  const socketManager = { broadcastToRoom() {}, broadcastAgentMessage() {}, emitToUser() {} };
  const router = {
    async resolveExplicitTargets(targets) {
      return [...targets];
    },
    async resolveConversationTargetsAtAdmission(targets) {
      return [...targets];
    },
    async ackCollectedCursors() {},
    async *routeExecution(owner, _prompt, thread, sourceId, targets, _intent, options) {
      routedSources.push(sourceId);
      const [catId] = targets;
      const execution = {
        userId: owner,
        threadId: thread,
        catId,
        invocationId: `successor-child:${sourceId}`,
        parentInvocationId: options.parentInvocationId,
        startedAt: Date.now(),
      };
      f.turns.createRunning({ ...execution, executionKind: 'ordinary', providerLifecycleTracked: true });
      const boundTaskId = await f.handoffs.start(sourceId, execution, execution.parentInvocationId);
      if (boundTaskId)
        bindings.push({
          sourceId,
          taskId: boundTaskId,
          executionRef: structuredClone(f.tasks.get(boundTaskId).executionRef),
        });
      await options.onLifecycleInvocationStarted(execution);
      starts.push({ sourceId, catId, threadId: thread });
      yield { type: 'done', catId, isFinal: true, timestamp: Date.now() };
    },
  };
  const processor = new QueueProcessor({
    queue: f.queue,
    messageStore: f.messages,
    taskStore: f.tasks,
    ordinaryTaskHandoffs: f.handoffs,
    turnExecutionStore: f.turns,
    invocationRecordStore: f.invocationRecords,
    invocationTracker: new InvocationTracker(),
    router,
    socketManager,
    log: { info() {}, warn() {}, error() {} },
  });
  const app = Fastify();
  t.after(() => app.close());
  installF163AdminTestSessionHook(app);
  await app.register(tasksRoutes, {
    taskStore: f.tasks,
    threadStore: f.threads,
    ordinaryTaskHandoffs: f.handoffs,
    messageStore: f.messages,
    invocationQueue: f.queue,
    queueProcessor: processor,
    socketManager,
  });
  await app.register(messagesRoutes, {
    registry: f.registry,
    router,
    socketManager,
    messageStore: f.messages,
    threadStore: f.threads,
  });
  const post = (payload) =>
    app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/manual-recovery`,
      headers: f163OwnerHeaders(),
      payload,
    });
  return { app, processor, starts, bindings, routedSources, post };
}
