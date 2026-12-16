import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AgentKeyRegistry } from '../../../dist/domains/cats/services/agents/agent-key/AgentKeyRegistry.js';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../../../dist/routes/callback-auth-prehandler.js';
import { registerPeopleCallbackReadRoutes } from '../../../../../../integrations/test/api/routes/memory/people-callback-read-routes.mjs';

test('People callback reads retain both authenticated consumer types and keep raw credentials in Host', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const agentKeys = new AgentKeyRegistry();
  const invocation = await registry.create('owner', 'codex', 'thread', 'parent');
  const key = await agentKeys.issue('codex', 'owner');
  const calls = [];
  let enabled = true;
  registerCallbackAuthHook(app, registry, { agentKeyRegistry: agentKeys });
  registerPeopleCallbackReadRoutes(
    app,
    {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push({ command, caller });
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        return command.operation === 'people.recall'
          ? { status: 'returned', value: { status: 'not_available', usageRecorded: false } }
          : {
              status: 'returned',
              value: { status: 409, error: 'memory_read_request_changed', readRequestId: 'read-drill' },
            };
      },
    },
    registry,
    agentKeys,
  );

  const recall = { method: 'POST', url: '/api/callbacks/person-memory/recall', payload: { alias: '  Person  ' } };
  assert.equal((await app.inject(recall)).statusCode, 401);
  const query = new URLSearchParams(invocation);
  const verified = await app.inject({ ...recall, url: `${recall.url}?${query}` });
  assert.equal(verified.statusCode, 200);
  assert.equal(calls[0].command.input.alias, 'Person');
  const { principal, requestSemantics } = calls[0].command.acknowledgement;
  assert.deepEqual(principal, {
    kind: 'invocation',
    userId: 'owner',
    catId: 'codex',
    threadId: 'thread',
    invocationId: invocation.invocationId,
    parentInvocationId: 'parent',
  });
  assert.equal(requestSemantics.body.alias, '  Person  ');
  assert.equal(JSON.stringify(calls[0].command).includes(invocation.callbackToken), false);

  const drill = {
    method: 'POST',
    url: '/api/callbacks/person-memory/drill',
    headers: { 'x-agent-key-secret': key.secret },
    payload: {
      personId: 'person_fixture',
      item: { kind: 'claim', id: 'claim_fixture' },
      timeWindow: { from: 0, to: 100 },
      readRequestId: 'read-drill',
    },
  };
  const retry = await app.inject(drill);
  assert.equal(retry.statusCode, 409);
  assert.deepEqual(retry.json(), { error: 'memory_read_request_changed', readRequestId: 'read-drill' });
  assert.deepEqual(calls[1].command.acknowledgement.principal, {
    kind: 'agent_key',
    userId: 'owner',
    catId: 'codex',
    agentKeyId: key.agentKeyId,
  });
  assert.equal(calls[1].caller.explicitPostProducer.kind, 'agent-key');
  assert.equal(JSON.stringify(calls[1].command).includes(key.secret), false);
  enabled = false;
  assert.equal((await app.inject(drill)).statusCode, 503);
  await agentKeys.revoke(key.agentKeyId, 'fixture');
  assert.equal((await app.inject(drill)).statusCode, 401);
  assert.equal(calls.length, 3);
});
