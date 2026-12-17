import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import './helpers/setup-cat-registry.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { projectAgentAdapterProcess } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentAdapterV2Access } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { isVerifiedAgentArchive } from '../dist/domains/plugin/declared/agent-adapter/verified-agent-archive.js';
import {
  dshDesktopAdapterRef,
  matchesRuntimeOfficialAgentProvider,
  needsColdStartTurnDeadline,
  officialAgentBindings,
  officialDshClient,
} from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

function localAdmission(instance) {
  return {
    instance,
    packageRecord: {
      pluginId: instance.pluginId,
      packageDigest: instance.packageDigest,
      packageState: 'installed',
      provenance: { kind: 'local-archive' },
    },
  };
}

test('a local session operation sends selected account scope only to the native transport', async () => {
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  const { admission, declaration } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  const { id, clientId, carriers, protocolVersion } = declaration;
  const scope = { cwd: process.cwd(), invocationId: 'history', timeoutMs: 1000, account: { id: 'selected-account' } };
  const signal = new AbortController().signal;
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => ({ id, clientId, carriers, protocolVersion, operations: ['listLocalSessions'] }),
      operationActivationSignal: () => signal,
      async invoke(_instance, action, params, context) {
        assert.equal(action, 'listLocalSessions');
        assert.deepEqual(params, { limit: 4 });
        assert.equal(context.nativeRuntime.localSessions.inspect, undefined);
        return context.nativeRuntime.localSessions.list(params.limit, context.signal);
      },
    },
    (_admission, _entry, invokeModule) => (action, params, signal, context) => {
      assert.equal(action, 'listLocalSessions');
      assert.deepEqual(context, {
        action,
        cwd: scope.cwd,
        roleId: 'member',
        localSession: { ...scope, limit: 4, forImport: undefined },
      });
      return invokeModule(action, params, signal, {
        localSessions: {
          async list(limit) {
            assert.equal(limit, 4);
            return { sessions: [], limited: false };
          },
          async inspect() {
            assert.fail('Only the selected history operation may receive its port');
          },
        },
      });
    },
  );
  const registry = new SessionImplementationRegistry();
  access.registerSession(admission, registry);
  const provider = registry.resolve(ref, { catId: 'member' });
  assert.deepEqual(await provider.listLocalSessions({ ...scope, limit: 4 }), { sessions: [], limited: false });
});

test('a local Worker registers without a native grant, while native plans need catalog provenance', () => {
  const ref = { pluginId: 'local.example-adapter', contributionId: 'example' };
  const lifetime = new AbortController();
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'instance',
    packageDigest: 'digest',
    lifecycleState: 'installed',
  };
  const registry = new SessionImplementationRegistry();
  const declarations = new Map([
    [
      instance.pluginInstanceId,
      {
        id: ref.contributionId,
        protocolVersion: 2,
        operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
      },
    ],
  ]);
  const access = createAgentAdapterV2Access(
    {},
    {
      agentAdapterV2: (instanceId) => declarations.get(instanceId),
      operationActivationSignal: () => lifetime.signal,
    },
  );

  const officialContributions = [
    [
      'official.agent-codex',
      'codex',
      ['app_server', 'cli'],
      [
        'plugin:local.agent-codex-app-server-candidate/codex-app-server',
        'plugin:official.agent-codex/codex-app-server',
      ],
    ],
    [
      'official.agent-claude-code',
      'claude-code',
      ['sdk', 'cli'],
      ['plugin:local.agent-claude-code-sdk-candidate/claude-sdk', 'plugin:official.agent-claude-code/claude-sdk'],
    ],
    [
      'official.agent-opencode',
      'opencode',
      ['acp', 'cli'],
      [
        'plugin:local.agent-opencode-run-json-candidate/opencode-run-json',
        'plugin:official.agent-opencode/opencode-run-json',
      ],
    ],
    ['official.agent-kimi', 'kimi', ['acp', 'cli'], []],
    ['official.agent-dsh', 'dsh', ['acp'], []],
    ['official.agent-agy', 'agy', ['acp', 'cli'], []],
  ];
  for (const [catalogId, contributionId, carriers, legacyRefs] of officialContributions) {
    const { declaration } = officialAgentArchiveFixture(catalogId, contributionId);
    assert.deepEqual([...declaration.carriers].sort(), [...carriers].sort(), contributionId);
    assert.deepEqual([...(declaration.legacyRefs ?? [])].sort(), [...legacyRefs].sort(), contributionId);
    assert.ok(declaration.launchPlan?.length, contributionId);
    declarations.set(catalogId, declaration);
    const admission = localAdmission({ ...instance, pluginId: catalogId, pluginInstanceId: catalogId });
    assert.equal(access.registerSession(admission, registry), undefined);
    assert.equal(registry.has({ pluginId: catalogId, contributionId }), false);
  }
  for (const [catalogId, contributionId, legacyRef] of [
    ['official.agent-codex', 'codex', 'plugin:local.agent-codex-app-server-candidate/codex-app-server'],
    ['official.agent-claude-code', 'claude-code', 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk'],
    ['official.agent-opencode', 'opencode', 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json'],
  ]) {
    const { declaration } = officialAgentArchiveFixture(catalogId, contributionId);
    assert.ok(declaration.legacyRefs?.includes(legacyRef), legacyRef);
    const pluginId = legacyRef.slice('plugin:'.length).split('/')[0];
    declarations.set(pluginId, declaration);
    const admission = localAdmission({ ...instance, pluginId, pluginInstanceId: pluginId });
    assert.equal(access.registerSession(admission, registry), undefined);
    assert.equal(registry.has({ pluginId, contributionId }), false);
  }
  const unregister = access.registerSession(localAdmission(instance), registry);
  assert.equal(registry.has(ref), true);
  unregister();
  assert.equal(registry.has(ref), false);
});

test('restored official legacy aliases resolve from real metadata while forged and local claims are rejected', () => {
  for (const [catalogId, contributionId, carrier, legacyRef] of [
    ['official.agent-codex', 'codex', 'app_server', 'plugin:official.agent-codex/codex-app-server'],
    ['official.agent-claude-code', 'claude-code', 'sdk', 'plugin:official.agent-claude-code/claude-sdk'],
    ['official.agent-opencode', 'opencode', 'cli', 'plugin:official.agent-opencode/opencode-run-json'],
  ]) {
    const { admission, declaration } = officialAgentArchiveFixture(catalogId, contributionId);
    const canonicalRef = { pluginId: catalogId, contributionId };
    const canonicalKey = `plugin:${catalogId}/${contributionId}`;
    assert.ok(declaration.carriers.includes(carrier), `${canonicalKey} carrier ${carrier}`);
    assert.ok(declaration.legacyRefs?.includes(legacyRef), legacyRef);
    const aliasMetadata = officialAgentBindings.metadata(legacyRef);
    assert.ok(aliasMetadata, legacyRef);
    assert.equal(officialAgentBindings.metadata(canonicalRef), aliasMetadata);
    assert.deepEqual(aliasMetadata.ref, canonicalRef);
    assert.equal(aliasMetadata.clientId, declaration.clientId);
    assert.deepEqual(aliasMetadata.memberCarriers, declaration.carriers);
    assert.equal(aliasMetadata.isFirstParty, true);
    assert.deepEqual(
      officialAgentBindings.resolve({ clientId: declaration.clientId, carrier, agentProvider: legacyRef }, undefined),
      canonicalRef,
    );
    assert.equal(matchesRuntimeOfficialAgentProvider(legacyRef, canonicalKey), true);
    assert.equal(isVerifiedAgentArchive(admission, declaration, legacyRef), true);

    const forgedRef = legacyRef.replace(/\/[^/]+$/u, '/forged-contribution');
    assert.equal(officialAgentBindings.metadata(forgedRef), undefined);
    assert.equal(matchesRuntimeOfficialAgentProvider(forgedRef, canonicalKey), false);
    assert.equal(isVerifiedAgentArchive(admission, declaration, forgedRef), false);
    assert.deepEqual(
      officialAgentBindings.resolve({ clientId: declaration.clientId, carrier, agentProvider: forgedRef }, undefined),
      { pluginId: catalogId, contributionId: 'forged-contribution' },
    );

    const localLegacyRef = declaration.legacyRefs?.find((candidate) => candidate.startsWith('plugin:local.'));
    assert.ok(localLegacyRef);
    assert.equal(isVerifiedAgentArchive(admission, declaration, localLegacyRef), true);
    const localClaim = {
      ...admission,
      packageRecord: {
        ...admission.packageRecord,
        provenance: { ...admission.packageRecord.provenance, kind: 'local-archive' },
      },
    };
    assert.equal(isVerifiedAgentArchive(localClaim, declaration, legacyRef), false);
    assert.equal(isVerifiedAgentArchive(localClaim, declaration, localLegacyRef), false);
  }
});

test('only an explicitly bound member sends portable session inputs without Host grants', async () => {
  const ref = { pluginId: 'local.portable-worker', contributionId: 'chat' };
  const role = 'portable-member';
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'worker-instance',
    packageDigest: 'worker-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleRevision: 1,
  };
  const lifetime = new AbortController();
  const calls = [];
  const admission = localAdmission(instance);
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => ({
        id: ref.contributionId,
        protocolVersion: 2,
        operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
      }),
      operationActivationSignal: () => lifetime.signal,
      async invoke(_instance, action, params, context) {
        assert.deepEqual(Object.keys(context), ['signal']);
        if (action === 'describe') return { title: 'Portable Worker' };
        calls.push({ action, params });
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'portable-id' } };
        if (action === 'startTurn')
          return (async function* () {
            yield { type: 'done', outcome: 'completed' };
          })();
        return { ok: true };
      },
    },
  );
  const registry = new SessionImplementationRegistry();
  access.registerSession(admission, registry);
  const open = {
    sessionId: 'worker-session',
    cwd: '/fixture',
    instructions: 'member',
    model: 'fixture',
    config: { effort: '' },
  };
  const unbound = registry.resolve(ref, { catId: 'unbound-member' });
  await assert.rejects(unbound.openSession(open, lifetime.signal), /未绑定/);
  catRegistry.register(role, { id: role, carrier: 'cli', agentProvider: 'plugin:local.portable-worker/chat' });
  const provider = registry.resolve(ref, { catId: role });
  for (const hostOptions of [
    { accountEnv: { FIXTURE: 'private' } },
    { executionAccount: { id: 'account' } },
    { toolExecutionPolicy: { mode: 'read_only' } },
    { codexAccountLaunch: {} },
  ])
    await assert.rejects(provider.openSession({ ...open, hostOptions }, lifetime.signal), /未获准/);
  assert.deepEqual(calls, []);
  assert.equal((await provider.openSession(open, lifetime.signal)).ok, true);
  const receipts = [];
  const refused = {
    invocation: { invocationId: 'not-admitted' },
    prompt: { kind: 'frozen', text: 'do not send' },
    hostOptions: {
      beforeProviderLaunch: async () => {
        throw Error('recorder rejected');
      },
    },
  };
  await assert.rejects(provider.startTurn(open.sessionId, refused, lifetime.signal), /recorder rejected/);
  assert.deepEqual(
    calls.map(({ action }) => action),
    ['openSession'],
  );
  const result = await provider.startTurn(
    open.sessionId,
    {
      invocation: { invocationId: 'turn' },
      prompt: { kind: 'frozen', text: 'hello' },
      hostOptions: {
        beforeProviderLaunch: async (request) => {
          assert.equal(calls.length, 1);
          receipts.push(request);
        },
      },
    },
    lifetime.signal,
  );
  assert.equal((await Array.fromAsync(result.events)).at(-1).outcome, 'completed');
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].message, { body: 'hello' });
  assert.deepEqual(receipts[0].nativeInstructions, [{ body: open.instructions }]);
  assert.equal(receipts[0].runtime.provider, 'plugin:local.portable-worker/chat');
  assert.equal(receipts[0].runtime.model, 'fixture');
  assert.equal(receipts[0].runtime.reasoningEffort, undefined);
  const cancelled = new AbortController(),
    entered = Promise.withResolvers(),
    finishPrepare = Promise.withResolvers();
  const cancelledTurn = provider.startTurn(
    open.sessionId,
    {
      invocation: { invocationId: 'cancelled' },
      prompt: { kind: 'frozen', text: 'cancelled input' },
      hostOptions: {
        beforeProviderLaunch: async () => {
          entered.resolve();
          await finishPrepare.promise;
        },
      },
    },
    cancelled.signal,
  );
  await entered.promise;
  cancelled.abort();
  finishPrepare.resolve();
  await assert.rejects(
    cancelledTurn,
    (error) => error.constructor.name === 'HostProviderLaunchRejected' && error.cause?.name === 'AbortError',
  );
  assert.equal(calls.length, 2);
  const prepareStarted = Promise.withResolvers(),
    resumePrepare = Promise.withResolvers();
  const inFlight = provider.startTurn(
    open.sessionId,
    {
      invocation: { invocationId: 'revoked' },
      prompt: { kind: 'frozen', text: 'revoked input' },
      hostOptions: {
        beforeProviderLaunch: async () => {
          prepareStarted.resolve();
          await resumePrepare.promise;
        },
      },
    },
    lifetime.signal,
  );
  await prepareStarted.promise;
  const previous = catRegistry.getAllConfigs();
  catRegistry.reset();
  Object.entries(previous).forEach(([id, config]) =>
    catRegistry.register(id, id === role ? { ...config, agentProvider: null } : config),
  );
  resumePrepare.resolve();
  await assert.rejects(inFlight, /未绑定/);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map(({ action }) => action),
    ['openSession', 'startTurn'],
  );
  assert.deepEqual(calls[1].params, { sessionId: 'worker-session', invocationId: 'turn', prompt: 'hello' });
});

test('a failed exit receipt still retires the native process', async () => {
  const activation = new AbortController();
  let terminations = 0;
  const open = projectAgentAdapterProcess(
    async () => ({
      stdout: [],
      stderr: [],
      exit: [],
      async write() {},
      async endInput() {},
      async terminate() {
        terminations++;
      },
    }),
    new AbortController().signal,
    activation.signal,
  );
  const { value: process } = await open({ hostSessionId: 'session', args: [] }, new AbortController().signal);
  await assert.rejects(Array.fromAsync(process.exit), /without an exit status/);
  await process.terminate();
  assert.equal(terminations, 1);
  await assert.rejects(process.write(new Uint8Array()), { name: 'InvalidStateError' });
});

test('an opening action cancelled before launch returns no live process', async () => {
  const operation = new AbortController();
  const activation = new AbortController();
  let pidStopped = false;
  const open = projectAgentAdapterProcess(
    async () => {
      operation.abort();
      const exited = Promise.withResolvers();
      return {
        stdout: [],
        stderr: [],
        exit: [exited.promise],
        async terminate() {
          pidStopped = true;
          exited.resolve({ code: 1, signal: null });
        },
      };
    },
    operation.signal,
    activation.signal,
  );
  await assert.rejects(open({ hostSessionId: 'session', args: [] }, new AbortController().signal), {
    name: 'AbortError',
  });
  assert.equal(pidStopped, true);
});

test('activation can retry cleanup if a cancelled launch failed to retire its child', async () => {
  const operation = new AbortController();
  const activation = new AbortController();
  const exited = Promise.withResolvers();
  let terminations = 0;
  const open = projectAgentAdapterProcess(
    async () => {
      operation.abort();
      return {
        stdout: [],
        stderr: [],
        exit: [exited.promise],
        async terminate() {
          if (++terminations === 1) throw new Error('child retirement failed');
          exited.resolve({ code: 1, signal: null });
        },
      };
    },
    operation.signal,
    activation.signal,
  );
  await assert.rejects(open({ hostSessionId: 'session', args: [] }, new AbortController().signal), /retirement failed/);
  activation.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(terminations, 2);
});

test('a cached Codex member reads its current preparation after hot enable', (t) => {
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const { admission, declaration } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  assert.ok(declaration.carriers.includes('app_server'));
  assert.ok(declaration.legacyRefs?.includes('plugin:official.agent-codex/codex-app-server'));
  const { id, clientId, carriers, protocolVersion } = declaration;
  const registry = new SessionImplementationRegistry();
  let enabled = false;
  const capture = async () => ({ model: 'astra' });
  const transport = Object.assign(async () => assert.fail('preparation does not launch the worker'), {
    captureInvocationOptionsFor: (role) => (enabled && role === 'astra' ? capture : undefined),
  });
  const access = createAgentAdapterV2Access(
    {},
    {
      agentAdapterV2: () => ({
        id,
        clientId,
        carriers,
        protocolVersion,
        operations: ['openSession', 'startTurn', 'release'],
      }),
      operationActivationSignal: () => new AbortController().signal,
    },
    () => transport,
  );
  t.after(access.registerSession(admission, registry));
  const provider = registry.resolve(ref, { catId: 'astra' });
  assert.equal(provider.captureInvocationOptions, undefined);
  enabled = true;
  assert.equal(registry.resolve(ref, { catId: 'astra' }), provider);
  assert.equal(provider.captureInvocationOptions, capture);
  enabled = false;
  assert.equal(provider.captureInvocationOptions, undefined);
});

test('the Worker response deadline starts after Host turn preparation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  selectProcessPlatform(t, 'win32');
  const ref = { pluginId: 'local.delayed-host-turn', contributionId: 'chat' };
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'worker-instance',
    packageDigest: 'worker-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleRevision: 1,
  };
  const lifetime = new AbortController();
  const admission = localAdmission(instance);
  let preparing = Promise.withResolvers();
  let prepared = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  let prepareCalls = 0;
  let workerCalls = 0;
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => ({
        id: ref.contributionId,
        protocolVersion: 2,
        operations: ['describe', 'openSession', 'startTurn'],
      }),
      operationActivationSignal: () => lifetime.signal,
      async invoke(_instance, action) {
        if (action === 'describe') return { title: 'Worker' };
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'native-id' } };
        workerCalls += 1;
        dispatched.resolve();
        return new Promise(() => {});
      },
    },
    (_admission, _declaration, invokeModule) =>
      Object.assign(
        async (action, params, signal) => {
          if (action === 'startTurn') {
            prepareCalls += 1;
            preparing.resolve();
            await prepared.promise;
          }
          return invokeModule(action, params, signal);
        },
        { startTurnDeadlineAtWorker: true },
      ),
  );
  const registry = new SessionImplementationRegistry();
  t.after(access.registerSession(admission, registry));
  const provider = registry.resolve(ref, { catId: 'test-member' });
  await provider.openSession({ sessionId: 'session', cwd: '/fixture', instructions: 'member' }, lifetime.signal);
  const response = provider.startTurn(
    'session',
    { invocation: { invocationId: 'invocation' }, prompt: { kind: 'frozen', text: 'prompt' } },
    lifetime.signal,
  );
  let observed;
  const settled = response.then(
    () => 'unexpected response',
    (error) => {
      observed = error;
      return error;
    },
  );
  await preparing.promise;
  t.mock.timers.tick(11_000);
  prepared.resolve();
  assert.equal(await Promise.race([dispatched.promise.then(() => 'dispatched'), settled]), 'dispatched');
  assert.equal(prepareCalls, 1);
  assert.equal(workerCalls, 1);
  t.mock.timers.tick(9_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observed, undefined);
  t.mock.timers.tick(1);
  assert.match((await settled).message, /Agent adapter action deadline exceeded/);

  preparing = Promise.withResolvers();
  prepared = Promise.withResolvers();
  const caller = new AbortController();
  const cancelled = provider.startTurn(
    'session',
    { invocation: { invocationId: 'cancelled' }, prompt: { kind: 'frozen', text: 'prompt' } },
    caller.signal,
  );
  const rejection = assert.rejects(cancelled, /cancelled by caller/);
  await preparing.promise;
  caller.abort(new Error('cancelled by caller'));
  prepared.resolve();
  await rejection;
  assert.equal(workerCalls, 1);
});

async function probeTurnStartupDeadline(t, ref, admission, hostOptions, expectedMs) {
  const lifetime = new AbortController();
  const dispatched = Promise.withResolvers();
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => ({
        id: ref.contributionId,
        protocolVersion: 2,
        operations: ['describe', 'openSession', 'startTurn'],
      }),
      operationActivationSignal: () => lifetime.signal,
      async invoke(_instance, action) {
        if (action === 'describe') return { title: 'Deadline probe' };
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'native-id' } };
        dispatched.resolve();
        return new Promise(() => {});
      },
    },
    (_admission, _declaration, invokeModule) => async (action, params, signal) => invokeModule(action, params, signal),
  );
  const registry = new SessionImplementationRegistry();
  const unregister = access.registerSession(admission, registry);
  t.after(unregister);
  const provider = registry.resolve(ref, { catId: 'deadline-member' });
  await provider.openSession({ sessionId: 'session', cwd: '/fixture', instructions: 'member' }, lifetime.signal);
  const settled = provider
    .startTurn(
      'session',
      {
        invocation: { invocationId: 'invocation' },
        prompt: { kind: 'frozen', text: 'prompt' },
        ...(hostOptions ? { hostOptions } : {}),
      },
      lifetime.signal,
    )
    .then(
      () => 'unexpected response',
      (error) => error,
    );
  await dispatched.promise;
  t.mock.timers.tick(expectedMs - 1);
  await new Promise((resolve) => setImmediate(resolve));
  const early = await Promise.race([settled.then(() => 'settled'), Promise.resolve('pending')]);
  assert.equal(early, 'pending');
  t.mock.timers.tick(1);
  assert.match((await settled).message, /Agent adapter action deadline exceeded/);
}

function selectProcessPlatform(t, platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(descriptor?.configurable, 'process.platform must be configurable for cross-platform deadline tests');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
}

test('non-target adapter Turns keep the 10s startup deadline on Windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  selectProcessPlatform(t, 'win32');
  const ref = { pluginId: 'local.agent-dsh', contributionId: 'dsh' };
  const admission = localAdmission({
    pluginId: ref.pluginId,
    pluginInstanceId: 'other-instance',
    packageDigest: 'other-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleRevision: 1,
  });
  await probeTurnStartupDeadline(t, ref, admission, { cliConfigArgs: ['--fixture'] }, 10_000);
});

test('cold-start adapter Turns keep 10s when nativeLaunch is absent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  selectProcessPlatform(t, 'win32');
  assert.equal(dshDesktopAdapterRef, `plugin:${officialDshClient.pluginId}/${officialDshClient.contributionId}`);
  const ref = { pluginId: officialDshClient.pluginId, contributionId: officialDshClient.contributionId };
  const { admission } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  await probeTurnStartupDeadline(t, ref, admission, undefined, 10_000);
});

test('cold-start adapter Turns get the 60s startup deadline on Windows with nativeLaunch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  selectProcessPlatform(t, 'win32');
  const ref = { pluginId: officialDshClient.pluginId, contributionId: officialDshClient.contributionId };
  const { admission } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  await probeTurnStartupDeadline(t, ref, admission, { cliConfigArgs: ['--fixture'] }, 60_000);
});

test('cold-start adapter Turns keep 10s outside Windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  selectProcessPlatform(t, 'linux');
  const ref = { pluginId: officialDshClient.pluginId, contributionId: officialDshClient.contributionId };
  const { admission } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  await probeTurnStartupDeadline(t, ref, admission, { cliConfigArgs: ['--fixture'] }, 10_000);
});

test('cold-start policy only trusts the first-party metadata identity', () => {
  assert.equal(
    needsColdStartTurnDeadline({
      pluginId: officialDshClient.pluginId,
      contributionId: officialDshClient.contributionId,
    }),
    true,
  );
  assert.equal(needsColdStartTurnDeadline({ pluginId: 'local.agent-dsh', contributionId: 'dsh' }), false);
  assert.equal(needsColdStartTurnDeadline({ pluginId: officialDshClient.pluginId, contributionId: 'other' }), false);
});

test('platform selector restores the host platform after selecting each branch', () => {
  const original = process.platform;
  const cleanups = [];
  selectProcessPlatform({ after: (cleanup) => cleanups.push(cleanup) }, original === 'win32' ? 'linux' : 'win32');
  assert.notEqual(process.platform, original);
  for (const cleanup of cleanups) cleanup();
  assert.equal(process.platform, original);
});
