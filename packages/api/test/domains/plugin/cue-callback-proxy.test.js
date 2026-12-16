import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../../../dist/routes/callback-auth-prehandler.js';
import { registerCuePluginCallbacks } from '../../../../../../integrations/test/api/routes/memory/cue-callback-routes.mjs';

test('Cue callbacks forward existing endpoint shapes and exact invocation scope to one plugin', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const { invocationId, callbackToken } = await registry.create(
    'owner',
    'codex',
    'thread',
    undefined,
    undefined,
    undefined,
    'origin',
    'strict',
  );
  const calls = [];
  let enabled = true;
  registerCallbackAuthHook(app, registry);
  registerCuePluginCallbacks(
    app,
    {
      async attempt(command, caller, signal) {
        await caller.assertCurrent();
        assert.equal(signal.aborted, false);
        calls.push([command, caller.userId, caller.invocationId, caller.originTriggerMessageId]);
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        if (command.operation === 'cue.drill')
          return {
            status: 'returned',
            value: {
              status: 'ok',
              payload: { fixture: true },
              source: { family: 'taste', revision: 'source-revision' },
            },
          };
        return { status: 'returned', value: { status: 409, error: 'application_evidence_required' } };
      },
    },
    registry,
  );
  const headers = { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken };
  const request = (method, payload, credentials = headers) =>
    app.inject({ method: 'POST', url: `/api/callbacks/memory-cues/${method}`, headers: credentials, payload });
  const drill = { handle: 'opaque', requestId: 'read' };
  assert.equal((await request('drill', drill, {})).statusCode, 401);
  assert.deepEqual((await request('drill', drill)).json(), {
    status: 'ok',
    payload: { fixture: true },
    source: { family: 'taste', revision: 'source-revision' },
  });
  assert.deepEqual(calls[0], [{ operation: 'cue.drill', input: drill }, 'owner', invocationId, 'origin']);
  const invalidDrill = await request('drill', { requestId: 'read' });
  assert.equal(invalidDrill.statusCode, 400);
  const callsBeforeRetired = calls.length;
  for (const operation of ['drill', 'outcome']) {
    const payload = {
      ...drill,
      handle: 'mch1.during.old.process',
      ...(operation === 'outcome' ? { outcome: 'dismissed' } : {}),
    };
    const retired = await request(operation, payload);
    assert.equal(retired.statusCode, 409);
    assert.deepEqual(retired.json(), { error: 'not_available' });
  }
  assert.equal(calls.length, callsBeforeRetired);
  const invalid = await request('prepare', { activity: 'bad' });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error, 'invalid_preparation');
  const outcome = await request('outcome', { ...drill, outcome: 'applied' });
  assert.equal(outcome.statusCode, 409);
  assert.deepEqual(outcome.json(), { error: 'application_evidence_required' });
  enabled = false;
  assert.equal((await request('drill', drill)).statusCode, 503);
  assert.equal((await request('outcome', { ...drill, outcome: 'applied' })).statusCode, 503);
  const prepare = await request('prepare', { activity: 'html', query: 'prepare' });
  assert.equal(prepare.statusCode, 503);
  assert.deepEqual(prepare.json(), {
    status: 'not_available',
    delivery: 'unknown',
    pointers: [],
  });
});

test('Cue callback deadline aborts the exact invocation grant and returns while the provider is pending', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const { invocationId, callbackToken } = await registry.create(
    'owner',
    'codex',
    'thread',
    undefined,
    undefined,
    undefined,
    'origin',
    'strict',
  );
  let action;
  registerCallbackAuthHook(app, registry);
  registerCuePluginCallbacks(
    app,
    {
      async attempt(_command, caller, signal) {
        await caller.assertCurrent();
        action.started.resolve({ caller, signal });
        return action.completed.promise;
      },
    },
    registry,
  );
  await app.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });

  for (const [operation, payload, status, body, late] of [
    [
      'prepare',
      { activity: 'html', query: '  fix layout  ' },
      503,
      { status: 'not_available', delivery: 'unknown', pointers: [] },
      { status: 'cancelled', delivery: 'unknown', pointers: [] },
    ],
    [
      'drill',
      { handle: 'opaque', requestId: 'read' },
      503,
      { error: 'memory_unavailable' },
      { status: 'ok', payload: { late: true }, source: { family: 'taste', revision: 'source-revision' } },
    ],
  ]) {
    action = { started: Promise.withResolvers(), completed: Promise.withResolvers() };
    const response = app.inject({
      method: 'POST',
      url: `/api/callbacks/memory-cues/${operation}`,
      headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
      payload,
    });
    const { caller, signal } = await action.started.promise;
    assert.equal(caller.memorySearch?.query, operation === 'prepare' ? 'html fix layout' : undefined);
    assert.equal(caller.memorySearch?.signal, operation === 'prepare' ? signal : undefined);
    t.mock.timers.tick(4_999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    const reply = await response;
    assert.equal(reply.statusCode, status);
    assert.deepEqual(reply.json(), body);
    assert.equal(signal.aborted, true);
    await assert.rejects(caller.assertCurrent(), { name: 'AbortError' });
    action.completed.resolve({ status: 'returned', value: late });
  }
});
