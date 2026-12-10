import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matterDispatchSchema } from '@clowder-ai/plugin-memory-contract/matter';
import Fastify from 'fastify';
import { MatterMemoryService } from '../../dist/domains/memory/matters/MatterMemoryService.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { eventsRoutes } from '../../dist/routes/events.js';
import { createMatterRouteProvider } from '../../dist/routes/memory-matter-provider.js';
import { memoryMatterRoutes } from '../../dist/routes/memory-matter-routes.js';
import { profileMemoryOwnerRoutes } from '../../dist/routes/profile-memory-owner.js';

test('profile card previews retain source visibility and never turn missing observations into zero', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let principal = 'owner',
    unavailable = false,
    observations = 0;
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = principal;
  });
  const entry = {
    id: 'corpus',
    layer: 'corpus',
    title: 'corpus',
    revision: 'r',
    content: 'Shared facts',
    status: 'active',
  };
  await app.register(profileMemoryOwnerRoutes, {
    ownerUserId: 'owner',
    proposalStore: { listByTarget: async () => [] },
    store: {
      list: async () => [entry],
      get: async () => entry,
      usage: async () => {
        observations++;
        if (unavailable) throw new Error('usage unavailable');
        return { outcome: 'found', usage: { allVersions: { read: 7 } } };
      },
      provenance: async () => ({
        outcome: 'found',
        coordinates: [
          { threadId: 'visible', messageId: 'source' },
          { threadId: 'hidden', messageId: 'secret' },
        ],
      }),
    },
    sourceReaders: {
      threadStore: {
        get: async (id) => ({ id, createdBy: id === 'visible' ? 'owner' : 'someone-else', visibility: 'private' }),
        list: async () => [],
      },
      messageStore: {
        getById: async (id) => ({
          id,
          threadId: 'visible',
          userId: 'owner',
          catId: null,
          timestamp: 10,
          content: 'Original',
          deliveryStatus: 'delivered',
        }),
      },
    },
  });
  const plain = await app.inject('/api/memory/profile');
  assert.equal(plain.statusCode, 200);
  assert.equal(plain.json().entries[0].preview, undefined);
  assert.equal(observations, 0);
  const preview = await app.inject('/api/memory/profile?preview=true');
  assert.equal(preview.headers['cache-control'], 'private, no-store');
  assert.equal(preview.json().entries[0].preview.readCount, 7);
  assert.deepEqual(
    preview.json().entries[0].preview.sources.sources.map((s) => s.messageId),
    ['source'],
  );
  assert.ok(!preview.body.includes('secret'));
  unavailable = true;
  const degraded = await app.inject('/api/memory/profile?preview=true');
  assert.equal(degraded.statusCode, 200);
  assert.equal(degraded.json().entries[0].content, 'Shared facts');
  assert.equal(degraded.json().entries[0].preview.readCount, undefined);
  principal = 'other';
  assert.equal((await app.inject('/api/memory/profile?preview=true')).statusCode, 403);
});

test('owner directory passes browser context to the authorized catalog while retaining unscoped management', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner';
  });
  const calls = [];
  await app.register(memoryMatterRoutes, {
    provider: () => ({
      catalog: async (actor, options) => {
        calls.push({ actor, options });
        return { items: [], nextCursor: null };
      },
    }),
  });
  assert.equal((await app.inject('/api/memory/matters?threadId=here&query=paper')).statusCode, 200);
  assert.deepEqual(calls[0], {
    actor: { userId: 'owner', viewer: { type: 'user' } },
    options: { threadId: 'here', query: 'paper', management: true },
  });
  await app.inject('/api/memory/matters');
  assert.deepEqual(calls[1].options, { management: true });
});

test('owner grouping crosses the real provider and strict plugin protocol without hiding archived or unavailable matters', async (t) => {
  const evidence = new SqliteEvidenceStore(':memory:');
  await evidence.initialize();
  t.after(() => evidence.close());
  const messages = new Map();
  const actor = { userId: 'owner', viewer: { type: 'user' } };
  const service = new MatterMemoryService({
    db: evidence.getDb(),
    runWrite: (operation) => evidence.runExclusive(operation),
    threadStore: { get: async (id) => ({ id, createdBy: 'owner' }), list: async () => [] },
    messageStore: { getById: async (id) => messages.get(id) ?? null },
  });
  const ids = {};
  for (const [name, threadId] of [
    ['local', 'here'],
    ['recent', 'elsewhere'],
    ['archived', 'here'],
    ['hidden', 'here'],
  ]) {
    const message = {
      id: name,
      threadId,
      userId: 'owner',
      from: { kind: 'user', userId: 'owner' },
      content: name,
      timestamp: 1,
      mentions: [],
    };
    messages.set(name, message);
    const result = await service.write(actor, {
      operation: 'create',
      requestId: name,
      title: name,
      sources: [{ threadId, messageId: name, segment: 'body', start: 0, end: name.length, quote: name }],
    });
    ids[name] = result.matter.matterId;
    if (name === 'archived')
      await service.write(actor, {
        operation: 'retire',
        requestId: 'retire',
        matterId: ids[name],
        expectedRevision: result.matter.revision,
      });
  }
  messages.delete('hidden');
  const calls = [];
  const provider = createMatterRouteProvider({
    canUseHostMemory: () => false,
    attempt: async (input, caller) => {
      const request = matterDispatchSchema.parse(input);
      calls.push({ operation: request.operation, caller });
      const reader = { userId: caller.userId, viewer: { type: 'user' } };
      // This is the existing plugin's owner protocol: catalog does not accept a threadId.
      const value =
        request.operation === 'matter.catalog'
          ? await service.catalog(reader, request.input)
          : request.operation === 'matter.project'
            ? await service.project(reader, request.input.matterId)
            : assert.fail(`unexpected operation ${request.operation}`);
      return { status: 'returned', value };
    },
  });
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-owner'] || 'owner';
  });
  await app.register(memoryMatterRoutes, { provider });
  const response = await app.inject('/api/memory/matters?threadId=here');
  assert.equal(response.statusCode, 200, response.body);
  const items = response.json().items;
  assert.equal(items.length, 4);
  assert.equal(items.find((item) => item.matterId === ids.local).hasThreadSource, true);
  assert.equal(items.find((item) => item.matterId === ids.recent).hasThreadSource, false);
  assert.equal(items.find((item) => item.matterId === ids.archived).status, 'retired');
  assert.equal(items.find((item) => item.matterId === ids.archived).hasThreadSource, true);
  assert.equal(items.find((item) => item.matterId === ids.hidden).unavailable, true);
  assert.equal(calls.filter((call) => call.operation === 'matter.project').length, 3);
  const foreign = await app.inject({
    url: '/api/memory/matters?threadId=here',
    headers: { 'x-owner': 'someone-else' },
  });
  assert.deepEqual(foreign.json().items, []);
});

test('event list links pass through the existing source gate and an unavailable source keeps the event readable', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner';
  });
  let hidden = false;
  const event = {
    eventId: 'event',
    ownerUserId: 'owner',
    type: '第一性原理',
    trigger: 'human_brake',
    cat: 'cat',
    threadId: 'thread',
    messageId: 'source',
    timestamp: 100,
    updatedAt: 100,
    summary: '原现场',
    status: 'active',
    confidence: 'high',
    cognitiveTransition: null,
    relatedHarness: null,
  };
  await app.register(eventsRoutes, {
    eventMemoryStore: { listEvents: async () => [event] },
    threadStore: {
      get: async () => ({ id: 'thread', createdBy: hidden ? 'other' : 'owner', visibility: 'private' }),
      list: async () => [],
    },
    messageStore: {
      getById: async () => ({
        id: 'source',
        threadId: 'thread',
        userId: 'owner',
        catId: null,
        timestamp: 10,
        content: 'Original',
        deliveryStatus: 'delivered',
      }),
    },
  });
  const preview = await app.inject('/api/memory/events?preview=true');
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().events[0].preview.sources.sources[0].canOpen, true);
  hidden = true;
  const denied = await app.inject('/api/memory/events?preview=true');
  assert.equal(denied.statusCode, 200);
  assert.equal(denied.json().events[0].summary, '原现场');
  assert.deepEqual(denied.json().events[0].preview.sources, { status: 'unavailable', sources: [] });
});
