import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { cuePluginRoutes } from '../../../dist/routes/memory/cue-plugin-routes.js';

test('Cue proxies keep legacy response statuses and grant Matter access only to the matching session', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-fixture-session']) request.sessionUserId = request.headers['x-fixture-session'];
  });
  const owner = { 'x-fixture-session': 'owner' };
  const calls = [];
  let current = true;
  await app.register(cuePluginRoutes, {
    threadStore: {
      get: async (id) => (id === 'thread' && current ? { id, createdBy: 'owner' } : null),
      list: async () => [],
    },
    async readBatch(input, caller) {
      assert.equal(caller.signal.aborted, false);
      calls.push({ input, userId: caller.userId, privateOwnerAccess: caller.privateOwnerAccess });
      if (input.invocationIds.includes('revoked')) current = false;
      return {
        threadId: input.threadId,
        invocations: input.invocationIds.map((invocationId) =>
          invocationId === 'foreign'
            ? { invocationId, status: 403, error: 'Forbidden' }
            : { invocationId, status: 200, cues: [] },
        ),
      };
    },
    async readMatter(input, caller) {
      calls.push({ input, userId: caller.userId, privateOwnerAccess: caller.privateOwnerAccess });
      return input.cueId === 'stale' ? { status: 'not_available' } : { status: 404, error: 'not_available' };
    },
  });
  const base = '/api/threads/thread';
  assert.equal((await app.inject({ url: `${base}/invocations/mine/memory-cues` })).statusCode, 401);
  assert.equal(
    (await app.inject({ url: `${base}/memory-cues?invocationIds=not-json`, headers: owner })).statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ url: `${base}/invocations/mine/memory-cues`, headers: { 'x-cat-cafe-user': 'foreign' } }))
      .statusCode,
    403,
  );
  const single = await app.inject({
    url: `${base}/invocations/mine/memory-cues`,
    headers: { 'x-cat-cafe-user': 'owner' },
  });
  assert.equal(single.statusCode, 200, single.body);
  assert.deepEqual(single.json(), { threadId: 'thread', invocationId: 'mine', cues: [] });
  assert.equal(calls.at(-1).privateOwnerAccess, false);
  assert.equal((await app.inject({ url: `${base}/invocations/foreign/memory-cues`, headers: owner })).statusCode, 403);
  const batch = await app.inject({
    url: `${base}/memory-cues`,
    query: { invocationIds: '["mine","foreign","mine"]' },
    headers: owner,
  });
  assert.equal(batch.statusCode, 200, batch.body);
  assert.deepEqual(
    batch.json().invocations.map(({ invocationId, status }) => [invocationId, status]),
    [
      ['mine', 200],
      ['foreign', 403],
    ],
  );
  assert.deepEqual(calls.at(-1), {
    input: { threadId: 'thread', invocationIds: ['mine', 'foreign'], includeMatter: true },
    userId: 'owner',
    privateOwnerAccess: true,
  });
  const matter = `${base}/invocations/mine/memory-cues`;
  assert.equal(
    (await app.inject({ url: `${matter}/stale/matter?catId=opus`, headers: { 'x-cat-cafe-user': 'owner' } }))
      .statusCode,
    401,
  );
  assert.equal((await app.inject({ url: `${matter}/stale/matter`, headers: owner })).statusCode, 404);
  const stale = await app.inject({ url: `${matter}/stale/matter?catId=opus`, headers: owner });
  assert.equal(stale.statusCode, 200);
  assert.deepEqual(stale.json(), { status: 'not_available' });
  assert.equal((await app.inject({ url: `${matter}/missing/matter?catId=opus`, headers: owner })).statusCode, 404);
  assert.equal((await app.inject({ url: `${base}/invocations/revoked/memory-cues`, headers: owner })).statusCode, 404);
});
