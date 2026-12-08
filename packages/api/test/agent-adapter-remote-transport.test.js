import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUNDLED_PACKAGE_ARCHIVES } from '../dist/domains/plugin/bundled-package-index.js';
import {
  createAgentAdapterRemoteTransport,
  createAgentAdapterRemoteTransportResolver,
} from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-remote-transport.js';

const endpoint = 'https://a2a.example.test/member';
const requestId = 'task-123';
const expectedRequest = (id) => ({
  jsonrpc: '2.0',
  id,
  method: 'tasks/send',
  params: { id, message: { role: 'user', parts: [{ type: 'text', text: 'frozen prompt' }] } },
});
const input = { requestId, body: expectedRequest(requestId) };

test('uses the role endpoint and credential for exactly one matching admitted request', async () => {
  const dispatched = [];
  const signal = new AbortController().signal;
  const requestJson = createAgentAdapterRemoteTransport({
    endpoint,
    bearerToken: 'fixture-token',
    signal,
    expectedRequest,
    onDispatched: (id) => dispatched.push(id),
    fetchFn: async (url, options) => {
      assert.equal(String(url), endpoint);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-token');
      assert.deepEqual(JSON.parse(options.body), input.body);
      assert.deepEqual(dispatched, [requestId]);
      return Response.json({ result: { status: 'completed' } }, { status: 200 });
    },
  });

  await assert.rejects(
    requestJson({ requestId, body: { ...input.body, method: 'tasks/cancel' } }, signal),
    /does not match the admitted turn/,
  );
  assert.deepEqual(dispatched, []);
  assert.deepEqual(await requestJson(input, signal), {
    status: 200,
    statusText: '',
    payload: { result: { status: 'completed' } },
  });
  await assert.rejects(requestJson(input, signal), /already dispatched/);
  assert.deepEqual(dispatched, [requestId]);
});

test('aborting either the adapter activation or caller cancels only the local wait', async () => {
  for (const abortActivation of [false, true]) {
    const activation = new AbortController();
    const caller = new AbortController();
    const dispatched = [];
    const requestJson = createAgentAdapterRemoteTransport({
      endpoint,
      signal: activation.signal,
      expectedRequest,
      onDispatched: (id) => dispatched.push(id),
      fetchFn: async (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        }),
    });
    const response = requestJson(input, caller.signal);
    assert.deepEqual(dispatched, [requestId]);
    if (abortActivation) activation.abort();
    else caller.abort();
    await assert.rejects(response, { name: 'AbortError' });
    assert.deepEqual(dispatched, [requestId]);
  }
});

test('never dispatches an already-aborted turn', async () => {
  const requestJson = createAgentAdapterRemoteTransport({
    endpoint,
    signal: AbortSignal.abort(),
    expectedRequest,
    onDispatched: () => assert.fail('aborted request was marked as dispatched'),
    fetchFn: async () => assert.fail('aborted request reached the remote endpoint'),
  });
  await assert.rejects(requestJson(input, new AbortController().signal), { name: 'AbortError' });
});

const roleId = 'remote-role';
const providerRef = 'plugin:official.agent-a2a/a2a';
const adapter = {
  protocolVersion: 2,
  id: 'a2a',
  clientId: 'a2a',
  carriers: ['cli'],
  capabilities: { remoteHttp: true },
  operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
};
const { catalogId, pluginId, packageDigest, version } = BUNDLED_PACKAGE_ARCHIVES['official.agent-a2a'];
const admission = {
  instance: { pluginId, packageDigest },
  packageRecord: {
    pluginId,
    packageDigest,
    version,
    provenance: { kind: 'catalog', catalogId, packageName: '@clowder-ai/agent-a2a' },
  },
};

test('selects the remote port only for a verified catalog adapter with the declared capability', () => {
  const resolver = createAgentAdapterRemoteTransportResolver({
    resolveRoleBinding: () => assert.fail(),
    resolveRoleEndpoint: () => assert.fail(),
  });
  const next = async () => assert.fail();
  assert.equal(resolver(admission, { ...adapter, capabilities: undefined }, next), undefined);
  const localArchive = {
    ...admission,
    packageRecord: {
      ...admission.packageRecord,
      provenance: {
        ...admission.packageRecord.provenance,
        kind: 'local-archive',
      },
    },
  };
  assert.equal(resolver(localArchive, adapter, next), undefined);
  const forgedDigest = 'unrecognized-archive';
  const forgedArchive = {
    instance: { ...admission.instance, packageDigest: forgedDigest },
    packageRecord: { ...admission.packageRecord, packageDigest: forgedDigest },
  };
  assert.equal(resolver(forgedArchive, adapter, next), undefined);
  assert.equal(typeof resolver(admission, adapter, next), 'function');
});

test('verifies the frozen prompt at the bound HTTP port before dispatch', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const resolver = createAgentAdapterRemoteTransportResolver({
    resolveRoleBinding: () => ({ pluginId: 'official.agent-a2a', contributionId: 'a2a' }),
    resolveRoleEndpoint: (id) => {
      assert.equal(id, roleId);
      return { url: endpoint, apiKey: 'fixture-token' };
    },
    fetchFn: async (_url, options) => {
      calls.push('fetch');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-token');
      return Response.json({ result: { status: 'completed' } });
    },
  });
  const transport = resolver(admission, adapter, async (action, params, scopedSignal, nativeRuntime) => {
    if (action === 'openSession') {
      assert.equal(nativeRuntime, undefined);
      return;
    }
    assert.equal(action, 'startTurn');
    assert.deepEqual(params, { prompt: 'frozen prompt' });
    calls.push('worker');
    return nativeRuntime.requestJson(input, scopedSignal);
  });
  await transport('openSession', {}, signal);
  await assert.rejects(transport('startTurn', { prompt: 'frozen prompt' }, signal), /admitted role and frozen prompt/);
  const result = await transport('startTurn', { prompt: 'frozen prompt' }, signal, {
    action: 'startTurn',
    roleId,
    beforeRemoteLaunch: async (prepared) => {
      assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.message));
      assert.deepEqual(prepared.message, { body: 'frozen prompt' });
      assert.deepEqual(prepared.runtime, { provider: providerRef, carrier: 'remote', protocol: 'json_rpc' });
      calls.push('prepare');
    },
    onRemoteExecutionDispatched: (execution) => {
      assert.deepEqual(execution, { kind: 'a2a_task', id: requestId });
      calls.push('dispatch');
    },
  });
  assert.deepEqual(calls, ['worker', 'prepare', 'dispatch', 'fetch']);
  assert.equal(result.status, 200);
});

test('checks the current role binding before granting its remote endpoint', async () => {
  const signal = new AbortController().signal;
  let binding = { pluginId: 'official.agent-a2a', contributionId: 'a2a' };
  let calls = 0;
  const resolver = createAgentAdapterRemoteTransportResolver({
    resolveRoleBinding: () => binding,
    resolveRoleEndpoint: () => ({ url: endpoint }),
  });
  const invoke = resolver(admission, adapter, async () => {
    calls++;
  });
  const request = { prompt: 'frozen prompt' };
  const context = { action: 'startTurn', roleId };
  await invoke('startTurn', request, signal, context);
  binding = { pluginId: 'other', contributionId: 'other' };
  await assert.rejects(invoke('startTurn', request, signal, context), /role binding is unavailable/);
  binding = undefined;
  await assert.rejects(invoke('startTurn', request, signal, context), /role binding is unavailable/);
  assert.equal(calls, 1);
});

test('withdrawing a contribution while the worker prepares leaves no remote request', async () => {
  const signal = new AbortController().signal;
  let withdraw = false;
  const resolver = createAgentAdapterRemoteTransportResolver({
    resolveRoleBinding: () => ({ pluginId: 'official.agent-a2a', contributionId: 'a2a' }),
    resolveRoleEndpoint: () => ({ url: endpoint }),
    fetchFn: async () => assert.fail('withdrawn contribution reached the remote endpoint'),
  });
  const transport = resolver(admission, adapter, async (_action, _params, workerSignal, runtime) => {
    await Promise.resolve();
    withdraw = true;
    return runtime.requestJson(input, workerSignal);
  });
  await assert.rejects(
    transport('startTurn', { prompt: 'frozen prompt' }, signal, {
      action: 'startTurn',
      roleId,
      beforeRemoteLaunch: async () => {
        if (withdraw) throw new Error('contribution withdrawn before dispatch');
      },
      onRemoteExecutionDispatched: () => assert.fail('withdrawn contribution was recorded as dispatched'),
    }),
    /contribution withdrawn before dispatch/,
  );
});
