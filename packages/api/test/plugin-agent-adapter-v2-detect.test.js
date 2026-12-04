import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterAccess } from '../dist/domains/plugin/declared/agent-adapter-access.js';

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
