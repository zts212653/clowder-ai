import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';
import { entityMemoryOwnerRoutes } from '../../../../../../integrations/test/api/routes/entity-memory-owner.mjs';

test('Entity hard-forget reaches the plugin only for the confirmed owner and never falls back after failure', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  const owner = 'entity-test-owner';
  await app.register(sessionRoute, { ownerUserId: owner });
  const entityId = 'concept:fixture';
  const command = {
    action: 'hard_forget',
    confirmed: true,
    requestId: 'entity-forget:218f2d5e-9f45-7d8c-a829-88f6440a4f15',
    expectedRevision: `sha256:${'a'.repeat(64)}`,
  };
  const effect = {
    action: 'hard_forget',
    memoryId: entityId,
    forgetScope: {
      canonicalMemory: 'deleted',
      derivedProjections: 'invalidated',
      originalSource: 'preserved',
      immutableAudit: 'retained',
    },
  };
  let calls = 0;
  let disabled = false;
  const provider = {
    async attempt(input, caller) {
      assert.equal(caller.userId, owner);
      assert.equal(caller.catId, 'user');
      assert.equal(caller.browserAuthority, 'confirmed');
      assert.equal(caller.memoryPrivateOwnerAccess, true);
      assert.equal(input.operation, 'entity.owner_action');
      assert.equal(input.input.entityId, entityId);
      assert.equal(input.input.command.requestId, command.requestId);
      await caller.assertCurrent();
      calls++;
      if (disabled) return { status: 'failed', effect: 'not_started' };
      if (input.input.command.expectedRevision !== command.expectedRevision)
        return { status: 'returned', value: { error: 'idempotency_conflict' } };
      return { status: 'returned', value: { ...effect, outcome: calls === 1 ? 'applied' : 'replayed' } };
    },
  };
  let fallbackCalls = 0;
  await app.register(entityMemoryOwnerRoutes, {
    ownerUserId: owner,
    provider,
    ownerActionProvider: provider,
    lifecycle: {
      async executeOwnerAction() {
        fallbackCalls++;
      },
    },
    proposalStore: {},
    sourceReaders: {},
  });

  const origin = 'http://localhost:3003';
  const login = (remoteAddress) => app.inject({ url: '/api/session', headers: { origin }, remoteAddress });
  const auth = (response) => ({
    origin,
    cookie: response.cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
    'x-csrf-token': response.json().csrfToken,
  });
  const headers = auth(await login());
  const other = auth(await login('192.0.2.3'));
  const post = (payload = command, requestHeaders = headers) =>
    app.inject({
      method: 'POST',
      url: '/api/plugins/official.memory/entities/concept%3Afixture/actions',
      headers: requestHeaders,
      payload,
    });
  assert.equal((await post(command, {})).statusCode, 403);
  assert.equal((await post(command, other)).statusCode, 403);
  assert.equal((await post(command, { ...headers, 'x-csrf-token': 'wrong' })).statusCode, 403);
  assert.equal((await post({ ...command, confirmed: false })).statusCode, 400);
  assert.equal(calls, 0);
  const first = await post();
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { ...effect, outcome: 'applied' });
  const replay = await post();
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), { ...effect, outcome: 'replayed' });
  const conflict = await post({ ...command, expectedRevision: `sha256:${'b'.repeat(64)}` });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: 'idempotency_conflict' });
  disabled = true;
  const unavailable = await post();
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { error: 'mutation_unavailable' });
  assert.equal(calls, 4);
  assert.equal(fallbackCalls, 0);
});
