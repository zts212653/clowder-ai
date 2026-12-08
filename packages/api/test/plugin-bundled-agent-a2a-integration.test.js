import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setupBundledA2AMember } from './helpers/bundled-a2a-member-fixture.js';

test('the bundled HTTP A2A Worker returns a reply through the registered session and one admitted request', async (t) => {
  const prompt = 'approved synthetic prompt';
  const reply = 'synthetic A2A reply';
  const byOrder = [];
  const observedRequests = [];
  const observedDispatches = [];
  const { service, projectRoot } = await setupBundledA2AMember(t, {
    observeWorker(action, params, nativeRuntime) {
      if (action === 'startTurn') {
        byOrder.push('worker');
        assert.deepEqual(Object.keys(nativeRuntime), ['requestJson']);
        assert.equal(params.prompt, prompt);
      } else {
        assert.equal(nativeRuntime, undefined);
      }
    },
    async fetchFn(_url, options) {
      byOrder.push('fetch');
      const body = JSON.parse(options.body);
      assert.deepEqual(body, {
        jsonrpc: '2.0',
        id: body.id,
        method: 'tasks/send',
        params: { id: body.id, message: { role: 'user', parts: [{ type: 'text', text: prompt }] } },
      });
      observedRequests.push(body);
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { status: 'completed', artifacts: [{ parts: [{ type: 'text', text: reply }] }] },
      });
    },
  });
  const messages = await Array.fromAsync(
    service.invoke(prompt, {
      hostSessionId: 'bundled-a2a-host-session',
      invocationId: 'fixture-invocation',
      signal: new AbortController().signal,
      workingDirectory: projectRoot,
      beforeProviderLaunch: async (request) => {
        byOrder.push('prepare');
        assert.ok(Object.isFrozen(request) && Object.isFrozen(request.message));
        assert.equal(request.message.body, prompt);
        assert.equal(request.runtime.provider, 'plugin:official.agent-a2a/a2a');
      },
      onRemoteExecutionDispatched(execution) {
        byOrder.push('dispatch');
        observedDispatches.push(execution);
      },
    }),
  );
  assert.deepEqual(
    messages.filter(({ type }) => type === 'text').map(({ content }) => content),
    [reply],
  );
  assert.equal(messages.at(-1)?.type, 'done');
  assert.deepEqual(byOrder, ['worker', 'prepare', 'dispatch', 'fetch']);
  assert.equal(observedRequests.length, 1);
  assert.deepEqual(observedDispatches, [{ kind: 'a2a_task', id: observedRequests[0].id }]);
});
