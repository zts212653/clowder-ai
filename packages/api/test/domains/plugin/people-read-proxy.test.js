import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { DIRECT_MEMORY_READ_SCHEMA } from '../../../dist/domains/memory/read-usage/direct-read-schema.js';
import { recordMemoryDirectRead } from '../../../dist/domains/memory/read-usage/MemoryDirectReadEvidence.js';
import { registerPeoplePluginReadRoutes } from '../../../dist/routes/memory/people-read-routes.js';
import { personMemoryOwnerReadRoutes } from '../../../dist/routes/person-memory-owner-read.js';

test('People callback preserves parent execution, legacy observations and public read statuses', async (t) => {
  const app = Fastify();
  const db = new Database(':memory:');
  db.exec(DIRECT_MEMORY_READ_SCHEMA);
  t.after(async () => {
    await app.close();
    db.close();
  });
  const principal = {
    kind: 'invocation',
    userId: 'owner',
    catId: 'codex',
    threadId: 'thread',
    invocationId: 'child',
    parentInvocationId: 'prior-parent',
  };
  const saved = { ...principal, callbackToken: 'fixture-only-token' };
  const path = '/api/callbacks/person-memory/recall';
  const revision = `sha256:${'a'.repeat(64)}`;
  const items = [
    { family: 'person_entity', anchor: 'person-memory:person_1', sourceRevision: revision, memoryRevision: revision },
  ];
  recordMemoryDirectRead(db, principal, 'read-1', items, {
    method: 'POST',
    route: path,
    params: {},
    body: { alias: 'Fixture' },
    query: { callbackToken: saved.callbackToken, invocationId: saved.invocationId },
  });
  const { request_digest: legacyDigest, invocation_id: recordedParent } = db
    .prepare('SELECT request_digest, invocation_id FROM memory_direct_read_requests')
    .get();
  assert.equal(recordedParent, principal.parentInvocationId);

  let current = true;
  let dispatched = 0;
  app.addHook('preHandler', async (request) => {
    if (request.headers['x-fixture-signed'] === 'yes') {
      request.callbackPrincipal = principal;
      request.callbackAuth = saved;
    }
  });
  registerPeoplePluginReadRoutes(app, {
    registry: {
      async verify(invocationId, callbackToken) {
        assert.equal(invocationId, principal.invocationId);
        assert.equal(callbackToken, saved.callbackToken);
        return current ? { ok: true, record: saved } : { ok: false };
      },
    },
    async dispatch(request, caller) {
      dispatched++;
      try {
        await caller.assertCurrent();
      } catch {
        return undefined;
      }
      assert.deepEqual(caller.memoryPeopleRead.principal, principal);
      assert.equal(Object.hasOwn(caller.memoryPeopleRead, 'requestSemantics'), false);
      if (request.operation === 'people.proposal.status') return { error: 'not_available' };
      if (request.operation === 'people.drill') {
        return { status: 409, error: 'memory_read_request_changed', readRequestId: request.input.readRequestId };
      }
      assert.equal(caller.memoryPeopleRead.digest(items), legacyDigest);
      return { status: 'not_available', usageRecorded: false, readRequestId: request.input.readRequestId };
    },
  });
  const signed = { 'x-fixture-signed': 'yes' };
  const recall = { method: 'POST', url: path, payload: { alias: 'Fixture', readRequestId: 'read-1' } };
  assert.equal((await app.inject(recall)).statusCode, 401);
  assert.equal(
    (await app.inject({ ...recall, headers: signed, payload: { alias: 'Fixture', userId: 'foreign' } })).statusCode,
    400,
  );
  assert.equal(dispatched, 0);
  const first = await app.inject({
    ...recall,
    headers: signed,
    query: { callbackToken: saved.callbackToken, invocationId: saved.invocationId },
  });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json(), { status: 'not_available', usageRecorded: false, readRequestId: 'read-1' });
  const conflict = await app.inject({
    method: 'POST',
    url: '/api/callbacks/person-memory/drill',
    headers: signed,
    payload: {
      personId: 'person_1',
      item: { kind: 'claim', id: 'claim_1' },
      timeWindow: { from: 0, to: 100 },
      readRequestId: 'read-1',
    },
  });
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.deepEqual(conflict.json(), { error: 'memory_read_request_changed', readRequestId: 'read-1' });
  assert.equal(
    (await app.inject({ url: '/api/callbacks/person-memory/proposals/person_candidate_123/status', headers: signed }))
      .statusCode,
    404,
  );
  current = false;
  assert.equal((await app.inject({ ...recall, headers: signed })).statusCode, 503);
});

test('Owner people HTTP reads use the plugin scope and preserve old error statuses', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  const calls = [];
  let ready = true;
  await app.register(personMemoryOwnerReadRoutes, {
    ownerUserId: 'owner',
    store: null,
    peopleProvider: {
      async attempt(request, caller) {
        assert.equal(caller.userId, 'owner');
        assert.equal(caller.catId, 'user');
        assert.equal(caller.memoryPrivateOwnerAccess, true);
        calls.push(request);
        if (!ready) return { status: 'failed', effect: 'not_started' };
        if (request.operation === 'people.owner.list')
          return {
            status: 'succeeded',
            value: {
              readStatus: 'ready',
              entries: [],
              meta: { count: 0, limit: request.input.limit, offset: 0, hasMore: false },
            },
          };
        if (request.operation === 'people.owner.source')
          return { status: 'succeeded', value: { status: 'unavailable', sources: [] } };
        return {
          status: 'succeeded',
          value: { error: request.input.deliveryRevision ? 'Revision changed' : 'not_available' },
        };
      },
    },
  });
  const base = '/api/memory/people';
  const headers = { 'x-fixture-session': 'owner' };
  assert.equal((await app.inject({ url: base })).statusCode, 401);
  assert.equal((await app.inject({ url: base, headers: { 'x-fixture-session': 'other' } })).statusCode, 403);
  const browse = await app.inject({ url: base, query: { limit: '12' }, headers });
  assert.equal(browse.statusCode, 200, browse.body);
  assert.deepEqual(calls[0], { operation: 'people.owner.list', input: { limit: 12 } });
  assert.equal((await app.inject({ url: `${base}/person_123`, headers })).statusCode, 404);
  assert.equal(
    (await app.inject({ url: `${base}/person_123`, query: { deliveryRevision: 'sha256:' + 'c'.repeat(64) }, headers }))
      .statusCode,
    409,
  );
  assert.equal((await app.inject({ url: `${base}/person_123/source?kind=claim`, headers })).statusCode, 400);
  const source = await app.inject({ url: `${base}/person_123/source?kind=person`, headers });
  assert.equal(source.statusCode, 200, source.body);
  assert.deepEqual(source.json(), { status: 'unavailable', sources: [] });
  assert.equal((await app.inject({ url: `${base}/person_123/usage`, headers })).statusCode, 400);
  ready = false;
  assert.equal((await app.inject({ url: base, headers })).statusCode, 503);
});

test('Owner deferred and proposal forget routes work with only the plugin configured', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
    request.sessionBindingId = 'fixture-session';
    request.sessionCsrfToken = 'fixture-csrf';
  });
  const calls = [];
  let available = true;
  await app.register(personMemoryOwnerReadRoutes, {
    ownerUserId: 'owner',
    store: null,
    peopleProvider: {
      async attempt(request, caller) {
        calls.push(request.operation);
        assert.equal(caller.userId, 'owner');
        assert.equal(caller.catId, 'user');
        await caller.assertCurrent();
        if (!available) return { status: 'failed', effect: 'not_started' };
        if (request.operation === 'people.deferred.list') {
          assert.equal(caller.memoryPeopleDeferredRead, true);
          return { status: 'succeeded', value: { entries: [], nextCursor: null } };
        }
        if (request.operation === 'people.deferred.action') {
          assert.deepEqual(caller.memoryPeopleDeferredAction, request.input);
          return { status: 'succeeded', value: { action: 'withdraw', outcome: 'applied' } };
        }
        if (request.input.kind === 'browser_person') {
          assert.deepEqual(caller.memoryPeoplePersonForget.input, request.input);
          return { status: 'succeeded', value: { outcome: 'not_available' } };
        }
        if (request.input.inspect) {
          assert.equal(caller.memoryPeopleProposalForget.input.proposalId, request.input.proposalId);
          return { status: 'succeeded', value: { outcome: 'absent' } };
        }
        assert.deepEqual(caller.memoryPeopleProposalForget.input, request.input);
        return { status: 'failed', effect: 'not_started' };
      },
    },
  });
  const headers = { 'x-fixture-session': 'owner', origin: 'http://127.0.0.1:52711', 'x-csrf-token': 'fixture-csrf' };
  const deferred = '/api/memory/people/deferred';
  const forget = '/api/person-memory-proposals/person_candidate_123/forget';
  assert.equal((await app.inject({ url: deferred })).statusCode, 401);
  assert.equal((await app.inject({ url: forget, headers: { 'x-fixture-session': 'other' } })).statusCode, 403);
  assert.equal((await app.inject({ url: deferred + '?limit=99', headers })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/person-memory-proposals/invalid/forget', headers })).statusCode, 400);
  assert.deepEqual((await app.inject({ url: deferred, headers })).json(), { entries: [], nextCursor: null });
  assert.deepEqual((await app.inject({ url: forget, headers })).json(), { outcome: 'absent' });
  const expectedRevision = 'sha256:' + 'b'.repeat(64);
  const deferredAction = {
    method: 'POST',
    url: deferred + '/deferred_person_' + 'a'.repeat(32) + '/actions',
    headers,
    payload: { action: 'withdraw', requestId: 'request-' + 'b'.repeat(40), expectedRevision, confirmed: true },
  };
  assert.equal((await app.inject({ ...deferredAction, headers: { 'x-fixture-session': 'owner' } })).statusCode, 403);
  assert.deepEqual((await app.inject(deferredAction)).json(), { action: 'withdraw', outcome: 'applied' });
  const forgetAction = {
    method: 'POST',
    url: forget,
    headers,
    payload: { requestId: 'person_forget_' + 'b'.repeat(40), expectedRevision, confirmed: true },
  };
  assert.equal(
    (await app.inject({ ...forgetAction, payload: { ...forgetAction.payload, confirmed: false } })).statusCode,
    400,
  );
  assert.equal((await app.inject(forgetAction)).statusCode, 503);
  const forgetPerson = await app.inject({
    method: 'POST',
    url: deferred.replace('/deferred', '/person_123/actions'),
    headers,
    payload: {
      action: 'hard_forget_person',
      requestId: forgetAction.payload.requestId,
      expectedPersonRevision: expectedRevision,
      confirmed: true,
    },
  });
  assert.equal(forgetPerson.statusCode, 404, forgetPerson.body);
  assert.deepEqual(forgetPerson.json(), { error: 'not_available' });
  assert.deepEqual(calls, [
    'people.deferred.list',
    'people.forget',
    'people.deferred.action',
    'people.forget',
    'people.forget',
  ]);
  available = false;
  assert.equal((await app.inject({ url: deferred, headers })).statusCode, 503);
  assert.equal((await app.inject({ url: forget, headers })).statusCode, 503);
});
