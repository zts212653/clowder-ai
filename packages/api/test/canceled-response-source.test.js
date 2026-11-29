import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { RedisAuthInvocationBackend } from '../dist/domains/cats/services/agents/invocation/RedisAuthInvocationBackend.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { TaskStore } from '../dist/domains/cats/services/stores/ports/TaskStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisTaskStore } from '../dist/domains/cats/services/stores/redis/RedisTaskStore.js';
import { RedisThreadStore } from '../dist/domains/cats/services/stores/redis/RedisThreadStore.js';
import { isTimelinePublished } from '../dist/domains/cats/services/stores/visibility.js';
import { callbacksRoutes } from '../dist/routes/callbacks.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const owned = ownedRedisFixture('canceled-response');

async function fixture(t, backend, status) {
  const redis = backend === 'redis' ? owned.client(`${randomUUID()}:`) : undefined;
  const messages = redis ? new RedisMessageStore(redis) : new MessageStore();
  const threads = redis ? new RedisThreadStore(redis) : new ThreadStore();
  const tasks = redis ? new RedisTaskStore(redis) : new TaskStore();
  const registry = new InvocationRegistry(redis ? { backend: new RedisAuthInvocationBackend(redis) } : undefined);
  const thread = await threads.create('owner', 'Canceled response remains published');
  const append = (extra) =>
    messages.append({ userId: 'owner', threadId: thread.id, mentions: [], timestamp: Date.now(), ...extra });
  const original = await append({ from: { kind: 'agent', catId: 'codex' }, content: 'Original accepted work' });
  const source = await append({
    from: { kind: 'agent', catId: 'gemini' },
    content: 'The response ended',
    deliveryStatus: 'queued',
    ...(status
      ? {
          lifecycle: {
            kind: 'response',
            orderKey: 'response-order',
            invocationId: 'failed-provider',
            targetId: 'gemini',
            inputEntryIds: ['original-admission'],
            inputMessageIds: [original.id],
            status,
            startedAt: Date.now() - 100,
            completedAt: Date.now(),
          },
        }
      : {}),
  });
  await messages.markCanceled(source.id);
  const task = await tasks.create({
    userId: 'owner',
    threadId: thread.id,
    createdBy: 'codex',
    ownerCatId: 'codex',
    sourceMessageId: original.id,
    title: 'Continue existing work',
    why: 'Original reason',
  });
  const sourceProof = {
    kind: 'message',
    threadId: thread.id,
    messageId: source.id,
    ...(status === 'failed'
      ? {
          persistentSourceCoords: [
            {
              sourceThreadId: thread.id,
              sourceMessageId: original.id,
              failureMessageId: source.id,
            },
          ],
        }
      : {}),
  };
  const auth = await registry.create(
    'owner',
    'codex',
    thread.id,
    undefined,
    undefined,
    undefined,
    source.id,
    'unknown',
    undefined,
    undefined,
    sourceProof,
  );
  const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
  const app = Fastify();
  t.after(() => app.close());
  await app.register(callbacksRoutes, {
    registry,
    messageStore: messages,
    threadStore: threads,
    taskStore: tasks,
    socketManager: { broadcastToRoom() {}, broadcastAgentMessage() {}, emitToUser() {} },
    evidenceStore: {
      search: async () => [],
      getByAnchor: async () => null,
      readMessagePassageState: () => ({ current: true, suppressThreadTitle: false }),
      searchMessagePassages: async () => ({
        passages: [
          {
            docAnchor: `thread-${thread.id}`,
            passageId: `msg-${original.id}`,
            threadId: thread.id,
            messageId: original.id,
            content: original.content,
            match: 'lexical',
          },
        ],
        meta: { effectiveMode: 'lexical', candidateLimit: 2000, truncated: false, freshness: 'unknown' },
      }),
    },
    reflectionService: { reflect: async () => '' },
  });
  return { app, headers, messages, tasks, source, original, task };
}

for (const backend of ['memory', 'redis']) {
  for (const status of ['canceled', 'failed']) {
    test(`${backend}: canceled delivery with ${status} response stays readable by exact HTTP drill and neighbor context`, async (t) => {
      const f = await fixture(t, backend, status);
      assert.equal(isTimelinePublished(await f.messages.getById(f.source.id)), true);
      const exact = await f.app.inject({
        headers: f.headers,
        url: `/api/callbacks/get-message?mode=full&messageId=${f.source.id}`,
      });
      const neighbor = await f.app.inject({
        headers: f.headers,
        url: `/api/callbacks/get-message?mode=full&contextCount=3&messageId=${f.original.id}`,
      });
      assert.deepEqual(
        {
          exact: exact.statusCode,
          context: neighbor.statusCode,
          containsResponse: neighbor.json().context?.some((m) => m.id === f.source.id),
        },
        { exact: 200, context: 200, containsResponse: true },
      );
    });
  }
  test(`${backend}: admitted failed response with canceled delivery can search and update its existing owner's Task`, async (t) => {
    const f = await fixture(t, backend, 'failed');
    const search = await f.app.inject({
      headers: f.headers,
      url: '/api/callbacks/search-evidence?q=accepted&mode=lexical&resultUnit=message',
    });
    const update = await f.app.inject({
      method: 'POST',
      headers: f.headers,
      url: '/api/callbacks/update-task',
      payload: { taskId: f.task.id, expectedOwnerRevision: 0, why: 'Failure recorded' },
    });
    assert.deepEqual({ search: search.statusCode, update: update.statusCode }, { search: 200, update: 200 });
    assert.deepEqual(
      search.json().results.map((r) => r.messageId),
      [f.original.id],
    );
    assert.equal((await f.tasks.get(f.task.id)).why, 'Failure recorded');
    await f.messages.softDelete(f.original.id, 'owner');
    assert.equal(
      (
        await f.app.inject({
          headers: f.headers,
          url: '/api/callbacks/search-evidence?q=accepted&mode=lexical&resultUnit=message',
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.app.inject({
          method: 'POST',
          headers: f.headers,
          url: '/api/callbacks/update-task',
          payload: { taskId: f.task.id, expectedOwnerRevision: 0, why: 'Must not commit' },
        })
      ).statusCode,
      409,
    );
    assert.equal((await f.tasks.get(f.task.id)).why, 'Failure recorded');
  });
  test(`${backend}: canceled non-response wake remains hidden and cannot authorize search or Task writes`, async (t) => {
    const f = await fixture(t, backend);
    const exact = await f.app.inject({
      headers: f.headers,
      url: `/api/callbacks/get-message?mode=full&messageId=${f.source.id}`,
    });
    const search = await f.app.inject({
      headers: f.headers,
      url: '/api/callbacks/search-evidence?q=accepted&mode=lexical&resultUnit=message',
    });
    const update = await f.app.inject({
      method: 'POST',
      headers: f.headers,
      url: '/api/callbacks/update-task',
      payload: { taskId: f.task.id, expectedOwnerRevision: 0, why: 'Must not commit' },
    });
    assert.deepEqual(
      { exact: exact.statusCode, search: search.statusCode, update: update.statusCode },
      { exact: 404, search: 403, update: 409 },
    );
    assert.equal((await f.tasks.get(f.task.id)).why, 'Original reason');
  });
}
