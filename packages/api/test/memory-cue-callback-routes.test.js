import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { registerCuePluginCallbacks } from '../../../../integrations/test/api/routes/memory/cue-callback-routes.mjs';

test('Cue maps current plugin outcomes and never retries mutation with the former Host issuer', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const auth = await registry.create('owner', 'codex', 'thread');
  registerCallbackAuthHook(app, registry);
  const seen = [];
  let result = { status: 410, error: 'expired' };
  registerCuePluginCallbacks(
    app,
    {
      async attempt(request, caller) {
        await caller.assertCurrent();
        seen.push([request, caller.userId, caller.threadId, caller.invocationId]);
        return { status: 'returned', value: result };
      },
    },
    registry,
  );
  const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
  const outcome = (payload) =>
    app.inject({ method: 'POST', url: '/api/callbacks/memory-cues/outcome', headers, payload });
  const submitted = { handle: 'mchp1.valid.fixture', requestId: 'request', outcome: 'applied' };
  assert.equal((await outcome({ ...submitted, rationale: 'not a valid wire field' })).statusCode, 400);
  assert.equal((await outcome({ ...submitted, handle: 'mch1.old.process' })).statusCode, 409);
  assert.deepEqual(seen, []);
  assert.equal((await outcome(submitted)).statusCode, 410);
  result = { status: 503, error: 'source_read_failed', retryable: true };
  const failedSource = await outcome(submitted);
  assert.equal(failedSource.statusCode, 503);
  assert.deepEqual(failedSource.json(), { error: 'source_read_failed', retryable: true });
  result = {
    status: 'recorded',
    outcome: 'applied',
    settlement: 'late_after_drill',
    outcomeRef: { ownerFeatureId: 'F287', ownerStateRef: 'receipt', version: '1' },
  };
  const lateSuccess = await outcome(submitted);
  assert.equal(lateSuccess.statusCode, 200);
  assert.deepEqual(lateSuccess.json(), result);
  assert.equal(seen.length, 3);
  for (const call of seen)
    assert.deepEqual(call, [{ operation: 'cue.outcome', input: submitted }, 'owner', 'thread', auth.invocationId]);
});
