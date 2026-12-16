import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../../../dist/routes/callback-auth-prehandler.js';
import { registerCallbackMemoryRoutes } from '../../../../../../integrations/test/api/routes/callback-memory-routes.mjs';

test('document callbacks use the installed Plugin and preserve the degraded response when it stops', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const invocation = await registry.create('owner', 'codex', 'thread');
  const seen = [];
  let enabled = true;
  registerCallbackAuthHook(app, registry);
  await registerCallbackMemoryRoutes(app, {
    registry,
    documentSearch: {
      async attempt(command, actor) {
        await actor.assertCurrent();
        seen.push([command, actor.userId, actor.threadId, actor.invocationId]);
        return enabled
          ? {
              status: 'returned',
              value: {
                degraded: false,
                results: [
                  {
                    anchor: 'F163',
                    title: 'Audit',
                    snippet: 'A project feature',
                    rank: 1,
                    matchRank: 'high',
                    relevance: { state: 'exact_anchor' },
                    sourceType: 'feature',
                  },
                ],
              },
            }
          : { status: 'failed', effect: 'not_started', error: new Error('disabled') };
      },
    },
  });
  const url = '/api/callbacks/search-evidence?q=F163&limit=2';
  assert.equal((await app.inject(url)).statusCode, 401);
  const headers = { 'x-invocation-id': invocation.invocationId, 'x-callback-token': invocation.callbackToken };
  const found = await app.inject({ url, headers });
  assert.equal(found.statusCode, 200);
  assert.equal(found.json().results[0].anchor, 'F163');
  assert.deepEqual(seen, [
    [
      { operation: 'search.callback_evidence', input: { query: 'F163', limit: 2 } },
      'owner',
      'thread',
      invocation.invocationId,
    ],
  ]);
  enabled = false;
  const disabled = await app.inject({ url, headers });
  assert.equal(disabled.statusCode, 200);
  assert.deepEqual(disabled.json(), { results: [], degraded: true, degradeReason: 'evidence_store_error' });
});
