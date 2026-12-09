import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { entityMemoryOwnerRoutes } from '../../../dist/routes/entity-memory-owner.js';
import { eventsRoutes } from '../../../dist/routes/events.js';
import { personMemoryOwnerReadRoutes } from '../../../dist/routes/person-memory-owner-read.js';

const ownerUserId = 'memory-owner-proxy';

function installSession(app) {
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.headers['x-fixture-owner']) {
      request.sessionUserId = request.headers['x-fixture-owner'];
      request.sessionCsrfToken = 'test-proof';
      request.sessionBindingId = 'test-browser';
    }
    done();
  });
}

test('event source route dispatches the plugin operation with owner scope and maps disabled memory to 503', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  const calls = [];
  let enabled = true;
  await app.register(eventsRoutes, {
    eventMemoryStore: {},
    eventPageProvider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push({ command, caller });
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('memory_unavailable') };
        return {
          status: 'returned',
          value: {
            status: 'ready',
            sources: [
              {
                label: 'Source thread',
                occurredAt: 100,
                speaker: '你',
                canOpen: true,
                threadId: 'thread-1',
                messageId: 'message-1',
              },
            ],
          },
        };
      },
    },
  });
  await app.ready();

  const response = await app.inject({
    url: '/api/memory/events/event-1/source?revision=sha256:' + 'a'.repeat(64),
    headers: { 'x-fixture-owner': ownerUserId },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(calls[0].command.operation, 'event.view.source');
  assert.equal(calls[0].command.input.eventId, 'event-1');
  assert.equal(calls[0].caller.userId, ownerUserId);

  enabled = false;
  const unavailable = await app.inject({
    url: '/api/memory/events/event-1/source?revision=sha256:' + 'a'.repeat(64),
    headers: { 'x-fixture-owner': ownerUserId },
  });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(
    (
      await app.inject({
        url: '/api/memory/events/event-1/source?revision=sha256:' + 'a'.repeat(64),
      })
    ).statusCode,
    401,
  );
});

test('entity list and detail routes use the plugin-backed owner store', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  const calls = [];
  const entry = {
    entityId: 'concept:owner-proxy',
    type: 'concept',
    canonicalName: 'Owner proxy',
    aliases: ['owner proxy'],
    provenance: [],
    stance: 'endorsed',
    visibilityScope: 'workspace',
    status: 'active',
    createdAt: '2026-10-06T00:00:00.000Z',
    updatedAt: '2026-10-06T00:00:00.000Z',
    revision: 'sha256:' + 'b'.repeat(64),
  };
  await app.register(entityMemoryOwnerRoutes, {
    ownerUserId,
    provider: {
      canUseHostMemory: () => false,
      isReady: () => false,
      attempt: async (command, caller) => {
        await caller.assertCurrent();
        calls.push({ command, caller });
        return { status: 'returned', value: command.operation === 'entity.list' ? [entry] : entry };
      },
    },
    proposalStore: { listByTarget: async () => [] },
    sourceReaders: { threadStore: {}, messageStore: {} },
  });
  await app.ready();

  const headers = { 'x-fixture-owner': ownerUserId };
  const list = await app.inject({ url: '/api/memory/entities', headers });
  assert.equal(list.statusCode, 200);
  assert.equal(calls[0].command.operation, 'entity.list');
  assert.equal(calls[0].caller.userId, ownerUserId);
  assert.equal(calls[0].caller.memoryPrivateOwnerAccess, true);
  const detail = await app.inject({ url: '/api/memory/entities/concept%3Aowner-proxy', headers });
  assert.equal(detail.statusCode, 200);
  assert.equal(calls[1].command.operation, 'entity.get');
  assert.equal(calls[1].command.input.entityId, 'concept:owner-proxy');
  const wrongOwner = await app.inject({ url: '/api/memory/entities', headers: { 'x-fixture-owner': 'other-user' } });
  assert.equal(wrongOwner.statusCode, 403);
});

test('the Entity mutation proxy preserves browser confirmation and forwards one owner action', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  const calls = [];
  const revision = `sha256:${'a'.repeat(64)}`;
  const provider = {
    async attempt(command, caller) {
      await caller.assertCurrent();
      calls.push([command, caller]);
      return {
        status: 'returned',
        value: { outcome: 'applied', action: 'correct', memoryId: 'concept:fixture', status: 'active', revision },
      };
    },
  };
  await app.register(entityMemoryOwnerRoutes, {
    ownerUserId,
    provider,
    ownerActionProvider: provider,
    proposalStore: { listByTarget: async () => [] },
    sourceReaders: { threadStore: {}, messageStore: {} },
  });
  const request = {
    method: 'POST',
    url: '/api/memory/entities/concept%3Afixture/actions',
    payload: {
      action: 'correct',
      requestId: 'entity-correct-on-isolated-fixture-0001',
      expectedRevision: revision,
      patch: { canonicalName: 'Corrected fixture' },
    },
  };
  const headers = { 'x-fixture-owner': ownerUserId, origin: 'http://127.0.0.1:49588' };
  assert.equal((await app.inject({ ...request, headers })).statusCode, 403);
  assert.equal(
    (
      await app.inject({
        ...request,
        headers: { ...headers, 'x-fixture-owner': 'other-user', 'x-csrf-token': 'test-proof' },
      })
    ).statusCode,
    403,
  );
  assert.equal(calls.length, 0);
  const result = await app.inject({ ...request, headers: { ...headers, 'x-csrf-token': 'test-proof' } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().revision, revision);
  assert.equal(calls.length, 1);
  const [[command, caller]] = calls;
  assert.deepEqual(command, {
    operation: 'entity.owner_action',
    input: { entityId: 'concept:fixture', command: request.payload },
  });
  assert.equal(caller.userId, ownerUserId);
  assert.equal(caller.browserAuthority, 'confirmed');
  assert.equal(caller.memoryPrivateOwnerAccess, true);
});

test('Event owner mutation keeps authentication, idempotency conflicts and unavailable status', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  const calls = [];
  let enabled = true;
  await app.register(eventsRoutes, {
    eventMemoryStore: {},
    ownerAction: {
      ownerUserId,
      provider: {
        async attempt(command, caller) {
          await caller.assertCurrent();
          calls.push([command, caller]);
          if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
          return { status: 'returned', value: { error: 'idempotency_conflict' } };
        },
      },
    },
  });
  const request = {
    method: 'POST',
    url: '/api/memory/events/event-owner/actions',
    payload: {
      action: 'retire',
      requestId: 'event-direct-owner-action-fixture-001',
      expectedRevision: `sha256:${'b'.repeat(64)}`,
    },
  };
  const headers = { 'x-fixture-owner': ownerUserId, origin: 'http://127.0.0.1:49588' };
  assert.equal((await app.inject({ ...request, headers })).statusCode, 403);
  assert.equal(
    (
      await app.inject({
        ...request,
        headers: { ...headers, 'x-fixture-owner': 'other-owner', 'x-csrf-token': 'test-proof' },
      })
    ).statusCode,
    403,
  );
  assert.equal(calls.length, 0);
  headers['x-csrf-token'] = 'test-proof';
  const conflict = await app.inject({ ...request, headers });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: 'idempotency_conflict' });
  assert.equal(calls[0][0].operation, 'event.owner_action');
  assert.equal(calls[0][0].input.eventId, 'event-owner');
  assert.equal(calls[0][1].browserAuthority, 'confirmed');
  assert.equal(calls[0][1].memoryPrivateOwnerAccess, true);
  enabled = false;
  assert.equal((await app.inject({ ...request, headers })).statusCode, 503);
});

test('People routes preserve owner checks and unavailable responses through plugin dispatch', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  const calls = [];
  let enabled = true;
  await app.register(personMemoryOwnerReadRoutes, {
    ownerUserId,
    store: null,
    ownerReadProvider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push({ command, caller });
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('memory_unavailable') };
        const responses = {
          'people.owner.list': {
            readStatus: 'ready',
            entries: [],
            meta: { count: 0, limit: 5, offset: 0, hasMore: false },
          },
          'people.owner.get': { error: 'not_available' },
          'people.owner.source': { status: 'unavailable', sources: [] },
          'people.owner.usage': { error: 'Revision changed' },
        };
        return { status: 'returned', value: responses[command.operation] };
      },
    },
  });
  const headers = { 'x-fixture-owner': ownerUserId };
  const people = '/api/memory/people';
  const person = people + '/person_owner_read';
  assert.equal((await app.inject({ url: people })).statusCode, 401);
  assert.equal((await app.inject({ url: people, headers: { 'x-fixture-owner': 'other-user' } })).statusCode, 403);
  assert.equal(calls.length, 0);
  const list = await app.inject({ url: people + '?limit=5', headers });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().meta.limit, 5);
  assert.equal((await app.inject({ url: person, headers })).statusCode, 404);
  const source = await app.inject({ url: person + '/source?kind=person', headers });
  assert.equal(source.statusCode, 200);
  assert.deepEqual(source.json(), { status: 'unavailable', sources: [] });
  assert.equal(
    (await app.inject({ url: person + '/usage?revision=sha256:' + 'b'.repeat(64), headers })).statusCode,
    409,
  );
  assert.deepEqual(
    calls.map(({ command }) => command.operation),
    ['people.owner.list', 'people.owner.get', 'people.owner.source', 'people.owner.usage'],
  );
  assert.ok(calls.every(({ caller }) => caller.userId === ownerUserId && caller.memoryPrivateOwnerAccess));
  enabled = false;
  assert.equal((await app.inject({ url: people, headers })).statusCode, 503);
  assert.equal((await app.inject({ url: person, headers })).statusCode, 503);
  assert.equal((await app.inject({ url: person + '/source?kind=person', headers })).statusCode, 503);
});
