import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setupBundledA2AMember } from './helpers/bundled-a2a-member-fixture.js';

test('the bundled HTTP A2A Worker returns a reply through the registered session and one admitted request', async (t) => {
  const prompt = 'approved synthetic prompt';
  const reply = 'synthetic A2A reply';
  const byOrder = [];
  const observedRequests = [];
  const observedDispatches = [];
  const bearer = 'synthetic-host-owned-credential';
  const receiver = createServer(async (request, response) => {
    byOrder.push('fetch');
    const raw = Buffer.concat(await Array.fromAsync(request)).toString('utf8');
    const body = JSON.parse(raw);
    observedRequests.push({ body, method: request.method, url: request.url, auth: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { status: 'completed', artifacts: [{ parts: [{ type: 'text', text: reply }] }] },
      }),
    );
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => new Promise((resolve, reject) => receiver.close((error) => (error ? reject(error) : resolve()))));
  const { service, projectRoot } = await setupBundledA2AMember(t, {
    endpoint: `http://127.0.0.1:${receiver.address().port}/fixture`,
    bearer,
    fetchFn: globalThis.fetch,
    observeWorker(action, params, nativeRuntime) {
      if (action === 'startTurn') {
        byOrder.push('worker');
        assert.deepEqual(Object.keys(nativeRuntime), ['requestJson']);
        assert.equal(params.prompt, prompt);
      } else {
        assert.equal(nativeRuntime, undefined);
      }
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
  assert.deepEqual(byOrder, ['prepare', 'worker', 'dispatch', 'fetch']);
  assert.equal(observedRequests.length, 1);
  const [{ body, method, url, auth }] = observedRequests;
  assert.equal(method, 'POST');
  assert.equal(url, '/fixture');
  assert.equal(auth, `Bearer ${bearer}`);
  assert.deepEqual(body, {
    jsonrpc: '2.0',
    id: body.id,
    method: 'tasks/send',
    params: { id: body.id, message: { role: 'user', parts: [{ type: 'text', text: prompt }] } },
  });
  assert.deepEqual(observedDispatches, [{ kind: 'a2a_task', id: body.id }]);
});
