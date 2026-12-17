import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matterDispatchSchema } from '@clowder-ai/plugin-memory-contract/matter';
import Fastify from 'fastify';
import { createMatterRouteProvider } from '../../dist/routes/memory-matter-provider.js';
import { memoryMatterRoutes } from '../../dist/routes/memory-matter-routes.js';

function item(matterId, status = 'active') {
  return {
    matterId,
    revision: 3,
    status,
    title: matterId,
    description: 'private',
    createdAt: 1,
    updatedAt: 2,
    entryCount: 1,
  };
}

function projected(matter, threadId, sourceStatus = 'thread_only') {
  return {
    matter,
    entries: [
      {
        entryId: 'entry',
        status: 'active',
        sourceStatus,
        attribution: 'author',
        source: { kind: 'thread', threadId, origin: 'explicit' },
      },
    ],
  };
}

async function directory(t, dispatch) {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-owner'];
  });
  const provider = createMatterRouteProvider({
    async attempt(input, caller) {
      await caller.assertCurrent();
      return dispatch(matterDispatchSchema.parse(input), caller);
    },
  });
  await app.register(memoryMatterRoutes, { provider });
  return (query, user = 'owner') =>
    app.inject({ url: `/api/memory/matters${query}`, headers: user ? { 'x-test-owner': user } : {} });
}

test('one failed owner projection hides only that item and retains page order, status and cursor', async (t) => {
  const failed = item('failed', 'retired');
  const visible = item('visible');
  const get = await directory(t, async (command, caller) => {
    assert.equal(caller.userId, 'owner');
    if (command.operation === 'matter.catalog') {
      assert.deepEqual(command.input, { query: 'paper', cursor: 'start', limit: 2, management: true });
      return { status: 'returned', value: { items: [failed, visible], nextCursor: 'continue' } };
    }
    assert.equal(command.operation, 'matter.project');
    if (command.input.matterId === failed.matterId) {
      return { status: 'failed', effect: 'unknown', error: new Error('projection unavailable') };
    }
    return { status: 'returned', value: projected(visible, 'here') };
  });
  const response = await get('?threadId=here&cursor=start&limit=2&query=paper');
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    items: [
      { matterId: 'failed', revision: 3, status: 'retired', unavailable: true },
      { ...visible, hasThreadSource: true },
    ],
    nextCursor: 'continue',
  });
});

test('owner directory preserves a provider access rejection and a catalog outage', async (t) => {
  const get = await directory(t, async (command, caller) => {
    if (command.operation === 'matter.catalog') {
      if (caller.userId === 'offline') return { status: 'failed', effect: 'not_started', error: new Error('offline') };
      return { status: 'returned', value: { items: [item('restricted')] } };
    }
    return { status: 'returned', value: { status: 'rejected', code: 'not_available' } };
  });
  const denied = await get('?threadId=here');
  assert.equal(denied.statusCode, 404);
  assert.equal(denied.json().error, 'not_available');
  assert.doesNotMatch(denied.body, /restricted|private/);
  assert.equal((await get('?threadId=here', 'offline')).statusCode, 503);
  assert.equal((await get('?threadId=here', null)).statusCode, 401);
});

test('owner grouping uses only visible current sources and preserves empty pages, archived rows and placeholders', async (t) => {
  const hidden = { matterId: 'hidden', revision: 1, status: 'active', unavailable: true };
  const rows = [item('local'), item('recent'), item('archived', 'retired'), item('changed'), item('missing'), hidden];
  const projections = [];
  const get = await directory(t, async (command, caller) => {
    if (command.operation === 'matter.catalog') {
      assert.equal(command.input.management, true);
      return {
        status: 'returned',
        value: caller.userId === 'owner' ? { items: rows } : { items: [], nextCursor: 'more' },
      };
    }
    assert.equal(command.operation, 'matter.project');
    assert.equal(caller.userId, 'owner');
    const id = command.input.matterId;
    projections.push(id);
    const row = rows.find((r) => r.matterId === id);
    return {
      status: 'returned',
      value:
        id === 'missing'
          ? null
          : projected(row, id === 'recent' ? 'elsewhere' : 'here', id === 'changed' ? 'changed' : 'thread_only'),
    };
  });
  assert.deepEqual((await get('')).json(), { items: rows });
  assert.deepEqual((await get('?threadId=here', 'other')).json(), { items: [], nextCursor: 'more' });
  assert.deepEqual(projections, []);
  assert.deepEqual((await get('?threadId=here')).json().items, [
    { ...rows[0], hasThreadSource: true },
    { ...rows[1], hasThreadSource: false },
    { ...rows[2], hasThreadSource: true },
    { ...rows[3], hasThreadSource: false },
    { matterId: 'missing', revision: 3, status: 'active', unavailable: true },
    hidden,
  ]);
  assert.deepEqual(projections, ['local', 'recent', 'archived', 'changed', 'missing']);
});

test('a projection of another revision cannot expose the stale catalog summary or group it under this thread', async (t) => {
  const row = item('revised');
  const get = await directory(t, async (command) => ({
    status: 'returned',
    value:
      command.operation === 'matter.catalog'
        ? { items: [row] }
        : projected({ ...row, revision: row.revision + 1 }, 'here'),
  }));
  assert.deepEqual((await get('?threadId=here')).json(), {
    items: [{ matterId: row.matterId, status: row.status, revision: row.revision, unavailable: true }],
  });
});

test('callback catalog keeps its provider grouping without browser projection calls', async () => {
  const row = { ...item('from-callback'), hasThreadSource: true };
  const caller = {
    userId: 'owner',
    catId: 'codex',
    threadId: 'here',
    invocationId: 'run',
    assertCurrent: async () => {},
  };
  const provider = createMatterRouteProvider({
    async attempt(input, scope) {
      assert.equal(scope, caller);
      assert.equal(matterDispatchSchema.parse(input).operation, 'matter.catalog');
      return { status: 'returned', value: { items: [row] } };
    },
  });
  const actor = { userId: 'owner', viewer: { type: 'cat', catId: 'codex' } };
  assert.deepEqual(await provider(caller).catalog(actor, { threadId: 'here' }), { items: [row] });
});
