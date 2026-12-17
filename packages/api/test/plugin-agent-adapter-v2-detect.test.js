import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { registerAgentAccessRoutes } from '../dist/routes/agent-adapters/agent-access-routes.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

function localAdmission(instance) {
  return {
    instance,
    packageRecord: {
      pluginId: instance.pluginId,
      packageDigest: instance.packageDigest,
      packageState: 'installed',
      version: '1.0.0',
      provenance: { kind: 'local-archive' },
    },
  };
}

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
  const admission = localAdmission(instance);
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => declaration,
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
  const unregister = access.registerSession(admission, registry);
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

  const inspectionStarted = Promise.withResolvers();
  const lateReady = Promise.withResolvers();
  inspectNative = (signal) => {
    inspectionStarted.resolve(signal);
    return lateReady.promise;
  };
  const pendingDetection = access.detect(ref);
  const inspectionSignal = await inspectionStarted.promise;
  unregister();
  lateReady.resolve({ status: 'ready', version: '9.9.9' });
  await assert.rejects(pendingDetection, { code: 'INSTANCE_NOT_RUNNABLE' });
  assert.equal(inspectionSignal.aborted, true);
  assert.equal(activation.signal.aborted, false);
  inspectNative = async () => ({ status: 'ready', version: '1.2.3' });
  assert.deepEqual(await access.detect(ref), { status: 'not-installed' });
  const unregisterSecond = access.registerSession(admission, registry);
  assert.deepEqual(await access.detect(ref), { status: 'ready', version: '1.2.3' });
  instance.activationState = 'disabled';
  await assert.rejects(access.detect(ref), { code: 'INSTANCE_NOT_RUNNABLE' });
  instance.activationState = 'enabled';
  activation.abort();
  activation = new AbortController();
  assert.deepEqual(await access.detect(ref), { status: 'not-installed' });
  unregisterSecond();
});

test(
  'catalog uses only the current declared V2 transport and releases its open process grant on unregister',
  { timeout: 60_000 },
  async () => {
    const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
    const {
      admission,
      declaration: { protocolVersion, ...entry },
    } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
    assert.deepEqual([...entry.carriers].sort(), ['cli', 'sdk']);
    assert.ok(entry.legacyRefs?.includes('plugin:official.agent-claude-code/claude-sdk'));
    assert.ok(entry.legacyRefs?.includes('plugin:local.agent-claude-code-sdk-candidate/claude-sdk'));
    admission.packageRecord.provenance.dependencyClosure = 'shipped';
    const declaration = { protocolVersion, adapters: [entry] };
    const activation = new AbortController();
    const registry = new SessionImplementationRegistry();
    const started = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const snapshot = {
      status: 'live',
      models: [{ value: 'sonnet', label: 'Sonnet', efforts: [{ value: 'high', label: 'high' }] }],
      defaultModel: 'sonnet',
      defaultModelSource: 'tool_config',
    };
    let hold = false;
    let startCount = 0;
    let decline = false;
    const access = createAgentAdapterV2Access(
      { readCurrentAuthority: async () => admission },
      {
        agentAdapterV2: () => declaration,
        operationActivationSignal: () => activation.signal,
        async invoke(_id, action, params, { nativeRuntime, signal }) {
          assert.equal(action, 'claude-code.catalog');
          assert.deepEqual(params, {
            requestId: params.requestId,
            planId: entry.launchPlan.find(({ action }) => action === 'catalog').id,
          });
          assert.match(params.requestId, /^[0-9a-f-]{36}$/i);
          assert.deepEqual(Object.keys(nativeRuntime), ['openProcess']);
          startCount += 1;
          if (hold) {
            started.resolve(signal);
            return finished.promise;
          }
          return decline ? { ...snapshot, credential: 'must-not-cross' } : snapshot;
        },
      },
    );
    const target = { cwd: process.cwd(), command: 'claude', model: 'sonnet[1m]' };
    assert.equal(await access.catalogGeneration(ref, target.cwd), undefined);
    assert.equal(await access.catalog(ref, target), undefined);
    const unregister = access.registerSession(admission, registry);
    const generation = await access.catalogGeneration(ref, target.cwd);
    assert.ok(generation);
    assert.equal(await access.catalog(ref, { ...target, generation: 'stale' }), undefined);
    assert.equal(startCount, 0);
    assert.deepEqual(await access.catalog(ref, { ...target, generation }), snapshot);
    decline = true;
    await assert.rejects(access.catalog(ref, target));
    decline = false;
    hold = true;
    const pending = access.catalog(ref, target);
    const operationSignal = await started.promise;
    unregister();
    finished.resolve(snapshot);
    await assert.rejects(pending, { code: 'INSTANCE_NOT_RUNNABLE' });
    assert.equal(operationSignal.aborted, true);
    assert.equal(await access.catalogGeneration(ref, target.cwd), undefined);
    assert.equal(await access.catalog(ref, target), undefined);
    assert.equal(startCount, 3);
  },
);

test('V2 detection exposes admitted readiness and refuses unavailable or unregistered workers', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'];
  });
  const ref = { pluginId: 'local.fixture', contributionId: 'fixture' };
  const adapterRef = 'plugin:local.fixture/fixture';
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'fixture-instance',
    packageDigest: 'fixture-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const registry = new SessionImplementationRegistry();
  const activation = new AbortController();
  const admission = localAdmission(instance);
  const inventory = {
    readCurrentAuthority: async () => admission,
    snapshot: async () => ({ instances: [instance] }),
  };
  let state = { status: 'login-required' };
  let workerCalls = 0;
  const access = createAgentAdapterV2Access(inventory, {
    agentAdapterV2: () => ({
      protocolVersion: 2,
      id: ref.contributionId,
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
  registerAgentAccessRoutes(app, {
    inventory,
    agentAdaptersV2: access,
    readCustomAcp: () => [{ id: 'legacy', label: 'Legacy', clientId: 'acp', installed: true, models: [] }],
  });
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

  const unregister = access.registerSession(admission, registry);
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
  assert.deepEqual(selected.json().adapterOrigin, {
    ref: adapterRef,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  });
  assert.equal(selected.json().candidates[0].state.status, 'login-required');

  state = { status: 'unavailable' };
  assert.equal((await post({ adapterRef })).statusCode, 503);
  // Request a fresh aggregate probe: selected probes bypass the shared TTL cache while aggregate
  // reads reuse the earlier completed probe for this adapter generation unless refresh is explicit.
  const unavailableAggregate = (await post({ refresh: true })).json();
  assert.equal(
    unavailableAggregate.partialFailures,
    undefined,
    'unavailable is a candidate state, not a probe failure',
  );
  assert.equal(
    unavailableAggregate.candidates.find(({ id }) => id === adapterRef)?.installed,
    false,
    'the unavailable adapter is still projected truthfully',
  );
  unregister();
  assert.equal((await post({ adapterRef })).statusCode, 503);
  instance.activationState = 'disabled';
  assert.deepEqual(
    (await post({})).json().candidates.map(({ id }) => id),
    ['legacy'],
  );
});
