import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createMemoryCueTools } from '../../../../integrations/test/mcp-server/tools/memory-cue-tools.mjs';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { registerCuePluginCallbacks } from '../../../../integrations/test/api/routes/memory/cue-callback-routes.mjs';

test('MCP preparation, original-source drill and outcome use the exact admitted route scope', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const auth = await registry.create('owner', 'codex', 'thread', undefined, undefined, undefined, 'trigger', 'strict');
  registerCallbackAuthHook(app, registry);
  const seen = [];
  const handle = 'mchp1.owner-bound.fixture';
  const source = { anchor: 'thread:original', revision: 'original-v1', visibility: 'owner_private' };
  registerCuePluginCallbacks(
    app,
    {
      async attempt(command, caller, signal) {
        await caller.assertCurrent();
        assert.equal(signal.aborted, false);
        assert.deepEqual(
          [caller.userId, caller.catId, caller.threadId, caller.invocationId, caller.originTriggerMessageId],
          ['owner', 'codex', 'thread', auth.invocationId, 'trigger'],
        );
        seen.push(command);
        if (command.operation === 'cue.prepare') {
          assert.equal(caller.memorySearch?.query, command.input.activity + ' ' + command.input.query);
          return {
            status: 'returned',
            value: {
              status: 'ok',
              delivery: 'unknown',
              opportunityId: 'opportunity',
              observedAt: 100,
              activity: command.input.activity,
              discoveryVersion: 'fixture',
              sources: [{ sourceId: 'published-evidence' }],
              pointers: [
                {
                  cueId: 'cue',
                  whyNow: 'Read the original rule',
                  association: { kind: 'indexed_query_match', queryDigest: 'fixture' },
                  source,
                  readRef: { kind: 'cue', handle, expectedRevision: source.revision },
                },
              ],
            },
          };
        }
        if (command.operation === 'cue.drill') {
          return {
            status: 'returned',
            value: {
              status: 'ok',
              payload: { text: 'Original source constraint' },
              source: { family: 'evidence', revision: source.revision },
            },
          };
        }
        return {
          status: 'returned',
          value: {
            status: 'recorded',
            outcome: 'dismissed',
            outcomeRef: { ownerFeatureId: 'F287', ownerStateRef: 'receipt', version: '1' },
          },
        };
      },
    },
    registry,
  );
  const tools = createMemoryCueTools(async (url, payload) => {
    const response = await app.inject({
      method: 'POST',
      url,
      payload,
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  });
  const prepared = await tools.handlePrepareMemoryContext({ activity: 'video', query: 'source constraint' });
  assert.equal(prepared.delivery, 'unknown');
  assert.ok(!JSON.stringify(prepared).includes('Original source constraint'));
  const original = await tools.handleDrillMemoryCue({
    handle: prepared.pointers[0].readRef.handle,
    expectedRevision: prepared.pointers[0].readRef.expectedRevision,
    clientRequestId: 'read',
  });
  assert.deepEqual(original.payload, { text: 'Original source constraint' });
  const completed = await tools.handleRecordMemoryCueOutcome({
    handle,
    outcome: 'dismissed',
    clientRequestId: 'settle',
  });
  assert.equal(completed.status, 'recorded');
  assert.deepEqual(seen, [
    { operation: 'cue.prepare', input: { activity: 'video', query: 'source constraint' } },
    { operation: 'cue.drill', input: { handle, requestId: 'read', expectedRevision: source.revision } },
    { operation: 'cue.outcome', input: { handle, outcome: 'dismissed', requestId: 'settle' } },
  ]);
});
