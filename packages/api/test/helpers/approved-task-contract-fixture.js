import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { Redis } from 'ioredis';
import { ActionSubjectTruthResolver } from '../../dist/domains/ball-custody/ActionSubjectTruthResolver.js';
import { ActionSuccessorAdmissionService } from '../../dist/domains/ball-custody/ActionSuccessorAdmissionService.js';
import { OrdinaryTaskHandoffService } from '../../dist/domains/ball-custody/OrdinaryTaskHandoffService.js';
import { createTaskApprovedDelegateProvider } from '../../dist/domains/ball-custody/ProposalStoreDelegateProvider.js';
import { RedisActionSuccessorLeaseStore } from '../../dist/domains/ball-custody/RedisActionSuccessorLeaseStore.js';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationRegistry } from '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { invokeSingleCat } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { RedisQueueLedgerStore } from '../../dist/domains/cats/services/agents/invocation/queue-ledger/RedisQueueLedgerStore.js';
import { InMemoryTurnExecutionStore } from '../../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { InvocationRecordStore } from '../../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { InMemoryProposalStore } from '../../dist/domains/cats/services/stores/ports/ProposalStore.js';
import { TaskStore } from '../../dist/domains/cats/services/stores/ports/TaskStore.js';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { RedisInvocationRecordStore } from '../../dist/domains/cats/services/stores/redis/RedisInvocationRecordStore.js';
import { RedisMessageStore } from '../../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisProposalStore } from '../../dist/domains/cats/services/stores/redis/RedisProposalStore.js';
import { RedisTaskStore } from '../../dist/domains/cats/services/stores/redis/RedisTaskStore.js';
import { RedisThreadStore } from '../../dist/domains/cats/services/stores/redis/RedisThreadStore.js';
import { RedisTurnExecutionStore } from '../../dist/domains/cats/services/stores/redis/RedisTurnExecutionStore.js';
import { callbacksRoutes } from '../../dist/routes/callbacks.js';
import { proposalRoutes } from '../../dist/routes/proposal-routes.js';
import { approvedTaskManagedCommandFixture } from './approved-task-managed-command-fixture.js';
import { assertRedisIsolationOrThrow, cleanupClientKeyspace } from './redis-test-helpers.js';

export const USER = 'approval-contract-user';
export const OWNER = 'codex';
export const TARGET = 'codex-sol';

export async function approvedTaskFixture(
  t,
  {
    legacy = true,
    governed = false,
    projectPath,
    autoStart = false,
    beforeApprove,
    preferredCats = [TARGET],
    approvalBody = {},
    memory = false,
    legacyProposer,
    managedCommands = false,
  } = {},
) {
  if (memory) assert.ok((autoStart || legacyProposer) && !legacy && !governed);
  else assertRedisIsolationOrThrow(process.env.REDIS_URL, 'approved Task contract journey');
  const redis = memory ? null : new Redis(process.env.REDIS_URL, { keyPrefix: `approved-task-${randomUUID()}:` });
  const proposals = redis ? new RedisProposalStore(redis) : new InMemoryProposalStore();
  const tasks = redis ? new RedisTaskStore(redis) : new TaskStore();
  const threads = redis ? new RedisThreadStore(redis, { ttlSeconds: 0 }) : new ThreadStore();
  const messages = redis ? new RedisMessageStore(redis) : new MessageStore();
  const turns = redis ? new RedisTurnExecutionStore(redis) : new InMemoryTurnExecutionStore();
  const registry = new InvocationRegistry();
  const queue = new InvocationQueue(redis ? new RedisQueueLedgerStore(redis) : undefined);
  const leases = redis ? new RedisActionSuccessorLeaseStore(redis) : undefined;
  const delegates = createTaskApprovedDelegateProvider(proposals, threads, messages);
  if (memory && legacyProposer) {
    const continueApprovedTask = proposals.continueApprovedTask.bind(proposals);
    proposals.continueApprovedTask = (input) =>
      continueApprovedTask(input, {
        task: (id) => tasks.get(id),
        child: (id) => threads.get(id),
        source: (id) => messages.getById(id),
        implementations: () => [],
      });
  }
  const resolver = leases
    ? new ActionSubjectTruthResolver(
        leases,
        {
          async get(id) {
            const task = await tasks.get(id);
            return task ? { ...task, developmentScope: task.entrustedWork?.developmentScope } : null;
          },
        },
        delegates,
      )
    : undefined;
  const admission = leases && resolver ? new ActionSuccessorAdmissionService(leases, resolver) : undefined;
  const handoffs = new OrdinaryTaskHandoffService({ tasks, messages, threads, turns, delegates, proposals });
  const sockets = { emitToUser() {}, broadcastToRoom() {}, broadcastAgentMessage() {} };
  const records = redis ? new RedisInvocationRecordStore(redis) : new InvocationRecordStore();
  const holdBallDeps = managedCommands
    ? approvedTaskManagedCommandFixture(t, {
        registry,
        messages,
        threads,
        queue,
        records,
        handoffs,
        userId: USER,
        sockets,
      })
    : undefined;
  const app = Fastify();
  t.after(async () => {
    await app.close();
    if (redis) {
      await cleanupClientKeyspace(redis);
      await redis.quit();
    }
  });
  await app.register(callbacksRoutes, {
    registry,
    ordinaryTaskHandoffs: handoffs,
    turnExecutionStore: turns,
    messageStore: messages,
    taskStore: tasks,
    threadStore: threads,
    proposalStore: proposals,
    socketManager: sockets,
    invocationQueue: queue,
    invocationRecordStore: records,
    ...(holdBallDeps ? { holdBallDeps } : {}),
    // The actual queue and fence are exercised; no model or external agent is started in this isolated fixture.
    router: {
      async *routeExecution() {},
      getExecutions() {
        return [];
      },
    },
    queueProcessor: { async tryAutoExecute() {} },
    actionSuccessorAdmissionService: admission,
    actionSuccessorLeaseStore: leases,
  });
  await app.register(proposalRoutes, {
    proposalStore: proposals,
    threadStore: threads,
    messageStore: messages,
    socketManager: sockets,
    ...(autoStart
      ? {
          ordinaryTaskHandoffs: handoffs,
          invocationQueue: queue,
          router: {
            async resolveTargetsAndIntent() {
              return { targetCats: [TARGET], intent: { intent: 'execute' }, hasMentions: false };
            },
          },
        }
      : {}),
  });
  const source = await threads.create(USER, 'Original Task owner', process.cwd());
  const origin = await messages.append({
    userId: USER,
    from: { kind: 'user', userId: USER },
    content: 'Carry out the already agreed A/B/C repair in the approved child.',
    threadId: source.id,
    mentions: [],
    timestamp: Date.now(),
  });
  const task = await tasks.create({
    threadId: source.id,
    title: 'Repair approved A/B/C',
    ownerCatId: OWNER,
    createdBy: legacyProposer ?? 'user',
    userId: USER,
    why: 'Original accepted work',
    ...(legacyProposer ? { sourceMessageId: origin.id } : {}),
    ...(governed ? { subjectKey: 'eval-case:kept-approved-task-contract' } : {}),
  });
  const auth = await registry.create(USER, OWNER, source.id, undefined, origin.id);
  await turns.createRunning({
    invocationId: auth.invocationId,
    parentInvocationId: auth.invocationId,
    userId: USER,
    catId: OWNER,
    threadId: source.id,
    executionKind: 'ordinary',
    startedAt: Date.now(),
    causal: { triggerMessageId: origin.id },
  });
  const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
  const proposalAuth = legacyProposer
    ? await registry.create(USER, legacyProposer, source.id, undefined, origin.id)
    : auth;
  const proposed = await app.inject({
    method: 'POST',
    url: '/api/callbacks/propose-thread',
    headers: { 'x-invocation-id': proposalAuth.invocationId, 'x-callback-token': proposalAuth.callbackToken },
    payload: {
      title: 'Approved implementation',
      reason: 'Complete the original A/B/C task',
      subjectTaskId: task.id,
      preferredCats,
      initialMessage: 'Implement A/B/C and return tested code. Preserve the original Task.',
      reportingMode: 'final-only',
      declaredWorkMode: autoStart || legacyProposer ? 'subtask' : 'parallel',
      ...(projectPath ? { projectPath } : {}),
    },
  });
  assert.equal(proposed.statusCode, 200, proposed.body);
  const proposalId = proposed.json().proposalId;
  const approve = (payload = approvalBody) =>
    app.inject({
      method: 'POST',
      url: `/api/proposals/${proposalId}/approve`,
      headers: { 'x-cat-cafe-user': USER },
      payload,
    });
  const approved = beforeApprove
    ? await beforeApprove({ approve, task, tasks, threads, auth, turns, queue, redis, proposalId, source, origin })
    : await approve();
  assert.equal(approved.statusCode, 200, approved.body);
  const childId = approved.json().threadId;
  if (legacy) await redis.hdel(`proposal:${proposalId}`, 'approvedTaskContract');
  if (!autoStart)
    await messages.append({
      userId: USER,
      from: { kind: 'agent', catId: TARGET },
      threadId: childId,
      content: 'READY. Read-only investigation completed; no implementation lease yet.',
      mentions: [],
      timestamp: Date.now(),
    });
  const input = { proposalId, taskId: task.id, clientRequestId: 'original-approved-contract' };
  const continueTask = (overrides = {}, authHeaders = headers) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/continue-approved-task',
      headers: authHeaders,
      payload: { ...input, ...overrides },
    });
  const implement = (overrides = {}, issuerHeaders = headers) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: issuerHeaders,
      payload: {
        threadId: childId,
        content: 'Implement the exact approved A/B/C contract.',
        targetCats: [TARGET],
        clientMessageId: 'one-implement-carrier',
        action: {
          subjectRef: `subject:task:${task.id}`,
          actionFamily: 'implement',
          successorSlot: 'implementer',
          mode: 'single',
          claimOrigin: 'structured_transfer',
          groundingEvidenceRef: `message:${origin.id}`,
          terminalPredicate: { kind: 'task_done' },
        },
        ...overrides,
      },
    });
  return {
    app,
    redis,
    proposals,
    tasks,
    threads,
    messages,
    registry,
    queue,
    auth,
    leases,
    delegates,
    handoffs,
    holdBallDeps,
    records,
    turns,
    resolver,
    admission,
    source,
    task,
    proposalId,
    approve,
    origin,
    childId,
    input,
    headers,
    continueTask,
    implement,
  };
}

export async function runApprovedTaskProvider(f, catId, source, interact) {
  const parentInvocationId = f.holdBallDeps
    ? (
        await f.records.create({
          threadId: f.childId,
          userId: USER,
          userMessageId: source.id,
          targetCats: [catId],
          intent: 'execute',
          idempotencyKey: randomUUID(),
          actionLeaseCarrier: { kind: 'none' },
        })
      ).invocationId
    : `parent-${catId}-${source.id}`;
  for await (const event of approvedTaskProviderEvents(f, catId, source, interact, { parentInvocationId })) {
    assert.notEqual(event.type, 'error', JSON.stringify(event));
  }
}

export async function* approvedTaskProviderEvents(f, catId, source, interact, dispatch) {
  yield* invokeSingleCat(
    {
      registry: f.registry,
      messageStore: f.messages,
      turnExecutionStore: f.turns,
      ordinaryTaskHandoffs: f.handoffs,
      apiUrl: 'http://fixture.invalid',
      threadStore: null,
      sessionManager: {
        async get() {},
        async getOrCreate() {
          return {};
        },
        async store() {},
        async delete() {},
        resolveWorkingDirectory() {
          return process.cwd();
        },
      },
    },
    {
      catId,
      threadId: f.childId,
      userId: USER,
      prompt: source.content,
      isLastCat: true,
      ...dispatch,
      a2aTriggerMessageId: source.id,
      executionCausal: { triggerMessageId: source.id },
      service: {
        async *invoke(prompt, options) {
          const invocationId = options.callbackEnv.CAT_CAFE_INVOCATION_ID;
          const headers = {
            'x-invocation-id': invocationId,
            'x-callback-token': options.callbackEnv.CAT_CAFE_CALLBACK_TOKEN,
          };
          await interact(headers, invocationId, prompt);
          yield { type: 'done', catId, timestamp: Date.now() };
        },
      },
    },
  );
}
