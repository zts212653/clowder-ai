import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { evidenceRoutes } from '../../../../../../integrations/test/api/routes/evidence.mjs';

test('document evidence verifies exact invocation headers and preserves unsigned owner reads', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const key = await registry.create(
    'owner',
    'codex',
    'owned-thread',
    undefined,
    undefined,
    undefined,
    undefined,
    'strict',
  );
  const readOnly = await registry.create(
    'owner',
    'codex',
    'restricted-thread',
    undefined,
    undefined,
    {
      mode: 'read_only',
      replayDeniedToolNames: [],
    },
    undefined,
    'strict',
  );
  const calls = [];
  await app.register(evidenceRoutes, {
    callbackRegistry: registry,
    publishedOwnerUserId: 'owner',
    evidenceSearchProvider: {
      async attempt({ input }, caller) {
        await caller.assertCurrent();
        calls.push([caller.userId, caller.catId, caller.threadId, caller.invocationId]);
        return {
          status: 'returned',
          value: {
            query: input.query,
            results: [],
            sources: [],
            resolverVersion: 'fixture',
            meta: { degraded: false },
          },
        };
      },
    },
  });
  const send = (headers) => app.inject({ method: 'GET', url: '/api/plugins/official.memory/evidence/search?q=matching&mode=lexical', headers });
  const auth = { 'x-invocation-id': key.invocationId, 'x-callback-token': key.callbackToken };
  const signed = await send(auth);
  assert.equal(signed.statusCode, 200, signed.body);
  assert.deepEqual(calls, [['owner', 'codex', 'owned-thread', key.invocationId]]);
  assert.equal((await send({ ...auth, 'x-callback-token': 'fixture-invalid' })).statusCode, 401);
  assert.equal((await send({ 'x-invocation-id': key.invocationId })).statusCode, 401);
  assert.equal(
    (
      await send({
        'x-invocation-id': readOnly.invocationId,
        'x-callback-token': readOnly.callbackToken,
      })
    ).statusCode,
    403,
  );
  const unsigned = await send({ 'x-cat-cafe-user': 'owner' });
  assert.equal(unsigned.statusCode, 200, unsigned.body);
  assert.deepEqual(calls[1].slice(1, 3), ['user', 'default']);
  assert.notEqual(calls[1][3], key.invocationId);
  assert.equal(calls.length, 2);
});
