import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterAccess } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { registerAgentAccessDetectionRoutes } from '../dist/routes/agent-access-detection-routes.js';

test('only the current registered V2 activation gives discovery an inspect-only grant', async () => {
  const ref = { pluginId: 'local.fixture', contributionId: 'fixture' };
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'fixture-instance',
    packageDigest: 'fixture-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const declaration = {
    protocolVersion: 2,
    id: ref.contributionId,
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
  };
  let activation = new AbortController();
  let inspectNative = async () => ({ status: 'ready', version: '1.2.3' });
  const transportCalls = [];
  const moduleCalls = [];
  const registry = new SessionImplementationRegistry();
  const access = createAgentAdapterAccess(
    { readCurrentAuthority: async () => ({ instance }) },
    {
      agentAdapter: () => declaration,
      operationActivationSignal: () => activation.signal,
      async invoke(_id, action, params, { nativeRuntime, signal }) {
        moduleCalls.push([action, Object.keys(nativeRuntime ?? {})]);
        switch (action) {
          case 'detect':
            assert.deepEqual(params, {});
            return (await nativeRuntime?.inspect?.(signal)) ?? { status: 'not-installed' };
          case 'describe':
            return { title: 'Fixture' };
          case 'openSession':
            return { ok: true, binding: { state: 'bound', nativeSessionId: 'fixture-native' } };
          case 'startTurn':
            return (async function* () {
              yield { type: 'done', outcome: 'completed' };
            })();
          default:
            return { ok: true };
        }
      },
    },
    (_admission, _declaration, invokeModule) => (action, params, signal, hostContext) => {
      transportCalls.push(action);
      if (action === 'detect') assert.equal(hostContext, undefined);
      return invokeModule(action, params, signal, {
        async inspect(signal) {
          assert.equal(signal.aborted, false);
          return inspectNative(signal);
        },
        async openProcess() {
          assert.fail('Discovery must not launch a provider process');
        },
      });
    },
  );

  assert.deepEqual(await access.detect(ref), { status: 'not-installed' });
  assert.equal(await access.detectRegistered(ref, new AbortController().signal), undefined);
  const unregister = access.registerSession({ instance }, registry);
  assert.deepEqual(await access.detect(ref), { status: 'ready', version: '1.2.3' });
  assert.deepEqual(await access.describe(ref), { title: 'Fixture' });
  assert.deepEqual(transportCalls, ['detect']);

  const signal = new AbortController().signal;
  const provider = registry.resolve(ref, { catId: 'fixture-cat' });
  await provider.openSession({ sessionId: 'fixture-session', cwd: 'fixture', instructions: 'fixture' }, signal);
  const turn = { invocationId: 'fixture-turn' };
  const started = await provider.startTurn(
    'fixture-session',
    { invocation: turn, prompt: { kind: 'frozen', text: 'fixture' } },
    signal,
  );
  assert.equal(started.ok, true);
  await Array.fromAsync(started.events);
  await provider.cancelTurn('fixture-session', turn, 'test');
  await provider.release('fixture-session', 'test');
  assert.deepEqual(moduleCalls, [
    ['detect', []],
    ['detect', ['inspect']],
    ['describe', []],
    ['describe', []],
    ['openSession', ['openProcess']],
    ['startTurn', ['openProcess']],
    ['cancel', []],
    ['release', []],
  ]);

  const observed = await access.detectRegistered(ref, signal);
  assert.equal(observed.binding.lifecycleRevision, instance.lifecycleRevision);
  assert.deepEqual(observed.candidates, [
    { id: ref.contributionId, label: 'Fixture', state: { status: 'ready', version: '1.2.3' } },
  ]);

  const inspectionStarted = Promise.withResolvers();
  const lateReady = Promise.withResolvers();
  inspectNative = (signal) => {
    inspectionStarted.resolve(signal);
    return lateReady.promise;
  };
  const pendingDetection = access.detectRegistered(ref, signal);
  const inspectionSignal = await inspectionStarted.promise;
  unregister();
  lateReady.resolve({ status: 'ready', version: '9.9.9' });
  await assert.rejects(pendingDetection, { code: 'INSTANCE_NOT_RUNNABLE' });
  assert.equal(inspectionSignal.aborted, true);
  assert.equal(activation.signal.aborted, false);
  inspectNative = async () => ({ status: 'ready', version: '1.2.3' });
  assert.deepEqual(await access.detect(ref), { status: 'not-installed' });
  const unregisterSecond = access.registerSession({ instance }, registry);
  assert.deepEqual(await access.detect(ref), { status: 'ready', version: '1.2.3' });
  instance.activationState = 'disabled';
  await assert.rejects(access.detect(ref), { code: 'INSTANCE_NOT_RUNNABLE' });
  instance.activationState = 'enabled';
  activation.abort();
  activation = new AbortController();
  assert.deepEqual(await access.detect(ref), { status: 'not-installed' });
  unregisterSecond();
});

test('typed detection exposes admitted adapter readiness and refuses unavailable or unregistered split workers', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'];
  });
  const instance = {
    pluginId: 'local.fixture',
    pluginInstanceId: 'instance',
    packageDigest: 'fixture-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  let state = { status: 'login-required' };
  let nativeAvailable = true;
  let workerCalls = 0;
  const activation = new AbortController();
  const registry = new SessionImplementationRegistry();
  const inventory = {
    readCurrentAuthority: async () => ({ instance }),
    snapshot: async () => ({ instances: [instance] }),
  };
  const access = createAgentAdapterAccess(inventory, {
    agentAdapter: () => ({
      protocolVersion: 2,
      id: 'fixture',
      operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
    }),
    operationActivationSignal: () => activation.signal,
    async invoke(_id, action) {
      workerCalls++;
      if (action === 'describe') return { title: 'Fixture adapter' };
      assert.equal(action, 'detect');
      return state;
    },
  });
  registerAgentAccessDetectionRoutes(
    app,
    { observe: async () => ({ ownsDesktop: false }) },
    async () => {
      if (!nativeAvailable) throw Error('fixture legacy discovery failed');
      return {
        runtimes: [{ id: 'legacy', label: 'Legacy', clientId: 'acp', installed: true, models: [] }],
        authenticationStatus: 'local_checked',
      };
    },
    { inventory, access },
  );
  const adapterRef = 'plugin:local.fixture/fixture';
  const post = (payload, authenticated = true) =>
    app.inject({
      method: 'POST',
      url: '/api/agent-access/v1/detect',
      headers: authenticated ? { 'x-test-session': 'fixture-user' } : {},
      payload,
    });

  assert.equal((await post({}, false)).statusCode, 401);
  assert.equal((await post({ adapterRef: 'invalid' })).statusCode, 400);
  assert.equal((await post({ adapterRef })).statusCode, 503);
  assert.equal(workerCalls, 0);

  const unregister = access.registerSession({ instance }, registry);
  const aggregate = (await post({ refresh: true })).json();
  assert.deepEqual(aggregate.readiness, { state: 'ready' });
  assert.deepEqual(
    aggregate.candidates.map(({ id }) => id),
    ['legacy', adapterRef],
  );
  assert.equal(aggregate.candidates[1].readiness.status, 'login_required');
  assert.equal(aggregate.candidates[1].acp.agentProvider, adapterRef);

  const selected = await post({ adapterRef });
  assert.equal(selected.statusCode, 200);
  assert.equal(selected.json().adapterOrigin.packageDigest, instance.packageDigest);
  assert.equal(selected.json().candidates[0].state.status, 'login-required');

  state = { status: 'unavailable' };
  assert.equal((await post({ adapterRef })).statusCode, 503);
  assert.deepEqual((await post({})).json().partialFailures, [{ id: adapterRef }]);
  nativeAvailable = false;
  assert.deepEqual((await post({})).json().readiness, { state: 'failed', action: 'retry' });

  unregister();
  assert.equal((await post({ adapterRef })).statusCode, 503);
  instance.activationState = 'disabled';
  assert.deepEqual((await post({})).json(), { readiness: { state: 'failed', action: 'retry' }, candidates: [] });
});
