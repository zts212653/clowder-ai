import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { registerCuePluginCallbacks } from '../../../../integrations/test/api/routes/memory/cue-callback-routes.mjs';

test('pending drill work keeps Host requests live and checks the invitation again before publication', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const auth = await registry.create('owner', 'codex', 'thread');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.get('/health', () => ({ ready: true }));
  registerCallbackAuthHook(app, registry);
  registerCuePluginCallbacks(
    app,
    {
      async attempt(command, caller) {
        assert.equal(command.operation, 'cue.drill');
        await caller.assertCurrent();
        entered.resolve();
        await release.promise;
        try {
          await caller.assertCurrent();
          return {
            status: 'returned',
            value: {
              status: 'ok',
              payload: { text: 'current only' },
              source: { family: 'taste', revision: 'rev1' },
            },
          };
        } catch (error) {
          return { status: 'failed', effect: 'unknown', error };
        }
      },
    },
    registry,
  );
  const request = app.inject({
    method: 'POST',
    url: '/api/callbacks/memory-cues/drill',
    headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
    payload: { handle: 'mchp1.valid.fixture', requestId: 'drill' },
  });
  await entered.promise;
  try {
    assert.deepEqual((await app.inject('/health')).json(), { ready: true });
    await registry.create('owner', 'codex', 'thread');
  } finally {
    release.resolve();
  }
  const denied = await request;
  assert.equal(denied.statusCode, 503);
  assert.deepEqual(denied.json(), { error: 'memory_unavailable' });
});
