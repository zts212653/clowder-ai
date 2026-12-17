import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { memoryCueInvocationReadRoutes } from '../.tmp/integration-tests/routes/memory-cue-invocation-read.mjs';

const owner = 'owner-1';
const other = 'owner-2';
const thread = 'thread-1';
const target = 'invocation-1';

async function fixture(t) {
  const calls = [];
  const threads = new Map([
    [thread, { id: thread, createdBy: owner }],
    ['other-thread', { id: 'other-thread', createdBy: other }],
    ['default', { id: 'default', createdBy: 'system' }],
  ]);
  const invocations = new Map([[target, { id: target, userId: owner, threadId: thread }]]);
  const children = new Map();
  const app = Fastify();
  t.after(() => app.close());
  const projected = [
    {
      cueId: 'cue1',
      resolverFamily: 'person_entity',
      sourceAnchor: 'person:fixture',
      sourceRevision: 'revision',
      consumerCatId: 'kimi',
      status: 'presented_unreported',
      invalidationReason: null,
      presentedAt: 1,
      lastEventAt: 1,
    },
  ];
  await app.register(memoryCueInvocationReadRoutes, {
    async readInvocationCues(userId, threadId, invocationId) {
      calls.push([userId, threadId, invocationId]);
      return projected;
    },
    threadStore: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list(userId) {
        return [...threads.values()].filter((row) => row.id === 'default' || row.createdBy === userId);
      },
    },
    invocationRecordStore: {
      async get(id) {
        return invocations.get(id) ?? null;
      },
    },
    turnExecutionStore: {
      async get(id) {
        return children.get(id) ?? null;
      },
    },
  });
  const read = (threadId, id, userId) =>
    app.inject({
      url: '/api/plugins/official.memory/threads/' + threadId + '/invocations/' + id + '/cues',
      headers: userId ? { 'x-cat-cafe-user': userId } : {},
    });
  return { calls, invocations, children, projected, read };
}

test('Cue single read checks the route thread and bound invocation before querying the plugin', async (t) => {
  const f = await fixture(t);
  for (const [threadId, invocationId, identity, status] of [
    [thread, target, undefined, 401],
    ['missing', target, owner, 404],
    ['other-thread', target, owner, 403],
    [thread, 'unknown', owner, 404],
    ['default', target, owner, 404],
  ]) {
    const response = await f.read(threadId, invocationId, identity);
    assert.equal(response.statusCode, status);
  }
  assert.deepEqual(f.calls, []);
  const response = await f.read(thread, target, owner);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { threadId: thread, invocationId: target, cues: f.projected });
  assert.deepEqual(f.calls, [[owner, thread, target]]);
});

test('Cue single read keeps shared conversations and child invocations bound to the exact current owner', async (t) => {
  const f = await fixture(t);
  f.invocations.set(target, { id: target, userId: other, threadId: 'default' });
  assert.equal((await f.read('default', target, owner)).statusCode, 403);
  assert.equal((await f.read('default', target, other)).statusCode, 200);
  f.invocations.set(target, { id: target, userId: owner, threadId: thread });
  f.children.set('child', { invocationId: 'child', parentInvocationId: target, userId: owner, threadId: thread });
  assert.equal((await f.read(thread, 'child', owner)).statusCode, 200);
  f.invocations.set(target, { id: target, userId: other, threadId: thread });
  assert.equal((await f.read(thread, 'child', owner)).statusCode, 403);
  assert.deepEqual(f.calls, [
    [other, 'default', target],
    [owner, thread, 'child'],
  ]);
});
