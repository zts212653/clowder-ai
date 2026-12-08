import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { eventsRoutes } from '../../dist/routes/events.js';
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
    options: { threadId: 'here', query: 'paper', management: false },
  });
  await app.inject('/api/memory/matters');
  assert.deepEqual(calls[1].options, { management: true });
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
