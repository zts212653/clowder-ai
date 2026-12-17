import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventPageDispatchSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import Fastify from 'fastify';
import { InvocationRegistry } from '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { eventsRoutes } from '../../dist/routes/events.js';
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
    readProposals: async (owner, targetPath, assertCurrent) => {
      assertCurrent();
      assert.equal(owner, 'owner');
      return [{ targetPath }];
    },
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
  assert.deepEqual(preview.json().entries[0].proposals, plain.json().entries[0].proposals);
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
  assert.equal(degraded.json().entries[0].preview.sources.sources[0].messageId, 'source');
  principal = 'other';
  assert.equal((await app.inject('/api/memory/profile?preview=true')).statusCode, 403);
});

test('event previews read only the session owner page, using its exact revisions and preserving pagination', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-test-owner'];
  });
  const event = {
    eventId: 'event',
    revision: `sha256:${'a'.repeat(64)}`,
    pendingCorrectionCount: 1,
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
  const meta = { count: 1, limit: 1, offset: 2, hasMore: true, nextOffset: 3 };
  const page = { events: [event], meta };
  const empty = { events: [], meta: { count: 0, limit: 1, offset: 2, hasMore: false } };
  const source = {
    status: 'ready',
    sources: [{ label: 'Source', canOpen: true, threadId: 'thread', messageId: 'source', occurredAt: 10 }],
  };
  const unavailable = { status: 'unavailable', sources: [] };
  const registry = new InvocationRegistry();
  const credentials = await registry.create('owner', 'codex', 'fixture-thread');
  let sourceResult = source;
  const calls = [];
  await app.register(eventsRoutes, {
    callbackRegistry: registry,
    eventPageProvider: {
      async attempt(input, caller) {
        await caller.assertCurrent();
        const command = eventPageDispatchSchema.parse(input);
        calls.push([caller.userId, command]);
        if (command.operation === 'event.view.list') {
          assert.deepEqual(command.input.filters, { limit: 1, offset: 2 });
          return { status: 'returned', value: caller.userId === 'other' ? empty : page };
        }
        assert.equal(command.operation, 'event.view.source');
        assert.deepEqual(command.input, { eventId: event.eventId, revision: event.revision });
        return sourceResult
          ? { status: 'returned', value: sourceResult }
          : { status: 'failed', effect: 'not_started', error: new Error('offline') };
      },
    },
  });
  const get = (owner, preview = true) =>
    app.inject({
      url: `/api/memory/events?limit=1&offset=2&ownerUserId=owner${preview ? '&preview=true' : ''}`,
      headers: { 'x-test-owner': owner },
    });
  assert.deepEqual((await get('owner', false)).json(), page);
  assert.deepEqual((await get('other')).json(), empty);
  assert.deepEqual(
    calls.map(([user, cmd]) => [user, cmd.operation]),
    [
      ['owner', 'event.view.list'],
      ['other', 'event.view.list'],
    ],
  );
  // A faulty provider must not turn a different user's event into a preview.
  const mismatched = await get('wrong-page');
  assert.equal(mismatched.statusCode, 403);
  assert.doesNotMatch(mismatched.body, /原现场/);
  assert.equal(calls.at(-1)[1].operation, 'event.view.list');

  const callback = await app.inject({
    url: '/api/memory/events?limit=1&offset=2&preview=true',
    headers: { 'x-invocation-id': credentials.invocationId, 'x-callback-token': credentials.callbackToken },
  });
  assert.deepEqual(callback.json(), page);
  const last = calls.at(-1)[1];
  assert.equal(last.operation, 'event.view.list');
  assert.equal(last.input.acknowledgement.principal.invocationId, credentials.invocationId);
  const preview = await get('owner');
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.headers['cache-control'], 'private, no-store');
  assert.deepEqual(preview.json(), { ...page, events: [{ ...event, preview: { sources: source } }] });
  assert.equal(calls.at(-1)[0], 'owner');
  for (const result of [unavailable, { status: 409, error: 'Revision changed' }, null]) {
    sourceResult = result;
    const response = await get('owner');
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { ...page, events: [{ ...event, preview: { sources: unavailable } }] });
  }
  sourceResult = { status: 403, error: 'owner scope required' };
  assert.equal((await get('owner')).statusCode, 403);
});
