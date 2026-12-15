import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import Fastify from 'fastify';
import { sessionImplementationKey } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../dist/domains/plugin/bundled-plugin-definitions.js';
import {
  dshDesktopAdapterRef,
  officialDshClient,
} from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { createInitialPluginWaiter } from '../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { registerAgentAccessRoutes } from '../../dist/routes/agent-adapters/agent-access-routes.js';
import { catsRoutes } from '../../dist/routes/cats.js';
import { registerDshSetupRoutes } from '../../dist/routes/dsh-setup-route.js';

async function fixture(
  t,
  agentAdaptersV2,
  findDshDesktop,
  readCustomAcp = () => [],
  startup,
  { logger, ...routeOptions } = {},
) {
  const app = logger ? Fastify({ logger }) : Fastify();
  t.after(() => app.close());
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session-user'];
  });
  const splitAuthorities = new Map();
  const calls = [];
  const routes = registerAgentAccessRoutes(app, {
    inventory: {
      readCurrentAuthority: async (id) => splitAuthorities.get(id),
    },
    agentAdaptersV2,
    findDshDesktop,
    readCustomAcp,
    waitForInitialPlugins: typeof startup === 'function' ? startup : startup?.waitForInitialPlugins,
    initialPluginsStarting: typeof startup === 'function' ? undefined : startup?.initialPluginsStarting,
    ...routeOptions,
    runtime: {
      attemptInvoke: async (...args) => {
        calls.push(args);
        assert.fail('Discovery must never dispatch to the retired Worker');
      },
    },
  });
  registerDshSetupRoutes(app, {
    readDetection: routes.readDetection,
    readDshAdapterDesktop: routes.readDshAdapterDesktop,
    dshDesktopOnboardingOwned: routes.dshDesktopOnboardingOwned,
    audit: async () => {},
  });
  const request = (payload = {}, authorized = true) =>
    app.inject({
      method: 'POST',
      url: '/api/agent-access/v1/detect',
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:3004', ...(authorized ? { 'x-test-session-user': owner } : {}) },
      payload,
    });
  return {
    calls,
    request,
    readClientDirectory: (actor) =>
      app.inject({
        url: '/api/agent-access/v1/clients',
        ...(actor ? { headers: { 'x-test-session-user': actor } } : {}),
      }),
    prepareDsh: (payload) =>
      app.inject({
        method: 'POST',
        url: '/api/cats/dsh-setup/prepare',
        remoteAddress: '127.0.0.1',
        headers: { host: 'localhost:3004', 'x-test-session-user': owner },
        payload: { revision: 'a'.repeat(64), provider: 'fixture', model: 'fixture', ...payload },
      }),
    setSplitAuthority: (id, value) => splitAuthorities.set(id, value),
    readDshConnectionGeneration: routes.readDshConnectionGeneration,
    readDshConnectionGenerationDetail: routes.readDshConnectionGenerationDetail,
    readDetection: routes.readDetection,
  };
}

function allBundledRuntime() {
  const authorities = new Map();
  const bindings = new Map();
  const declarations = new Map();
  const list = [];
  for (const { manifest, producer } of BUNDLED_AGENT_DEFINITIONS) {
    const instance = {
      pluginId: manifest.pluginId,
      pluginInstanceId: manifest.pluginId + '-instance',
      packageDigest: manifest.pluginId + '-digest',
      lifecycleRevision: 1,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
    };
    authorities.set(manifest.pluginId, {
      instance,
      ...(manifest.pluginId === officialDshClient.pluginId
        ? {
            packageRecord: {
              packageDigest: instance.packageDigest,
              packageState: 'installed',
              provenance: {
                kind: 'catalog',
                catalogId: officialDshClient.catalogId,
                packageName: officialDshClient.packageName,
              },
            },
          }
        : {}),
    });
    declarations.set(instance.pluginInstanceId, producer.adapterDeclaration);
    for (const adapter of producer.adapterDeclaration.adapters) {
      const binding = {
        ref: sessionImplementationKey({ pluginId: manifest.pluginId, contributionId: adapter.id }),
        pluginInstanceId: instance.pluginInstanceId,
        packageDigest: instance.packageDigest,
        lifecycleRevision: instance.lifecycleRevision,
      };
      bindings.set(binding.ref, binding);
      list.push(binding);
    }
  }
  return {
    authorities,
    bindings: list,
    runtime: {
      list: async () => list,
      declaration: (instanceId) => declarations.get(instanceId),
      describe: async () => ({ title: 'Bundled fixture' }),
      async detectWithBinding(target) {
        const binding = bindings.get(sessionImplementationKey(target));
        return binding && { status: 'not-installed', binding };
      },
    },
  };
}

test('the bundled client directory reads without the legacy Worker and keeps the session guard', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.readClientDirectory()).statusCode, 401);
  for (const actor of ['owner-user', 'another-session']) {
    const response = await f.readClientDirectory(actor);
    assert.equal(response.statusCode, 200, response.body);
    const directory = response.json();
    assert.deepEqual(directory.readiness, { state: 'ready' });
    assert.equal(directory.windowsPluginOnlyRouting, process.platform === 'win32');
    assert.deepEqual(directory.clients.map(({ id }) => id).sort(), [
      'a2a',
      'acp',
      'anthropic',
      'codeagent',
      'google',
      'kimi',
      'openai',
      'opencode',
    ]);
    assert.ok(directory.clients.every(({ label }) => label.length > 0));
    assert.equal(directory.clients.find(({ id }) => id === 'acp')?.label, 'ACP Client');
  }
  assert.deepEqual(f.calls, []);
});

for (const { pluginId, contributionId, clientId, carrier, title } of [
  {
    pluginId: 'official.agent-codex',
    contributionId: 'codex-app-server',
    clientId: 'openai',
    carrier: 'app_server',
    title: 'Codex App Server',
  },
  { pluginId: 'official.agent-a2a', contributionId: 'a2a', clientId: 'a2a', carrier: 'cli', title: 'HTTP A2A' },
]) {
  test(title + ' member detection projects its declared client without an ACP launcher', async (t) => {
    const ref = 'plugin:' + pluginId + '/' + contributionId;
    const instance = {
      pluginId,
      pluginInstanceId: pluginId + '-instance',
      packageDigest: pluginId + '-bytes',
      lifecycleRevision: 6,
      activationState: 'enabled',
      runtimeState: 'healthy',
      lifecycleState: 'installed',
    };
    const binding = {
      ref,
      pluginInstanceId: instance.pluginInstanceId,
      packageDigest: instance.packageDigest,
      lifecycleRevision: 6,
    };
    const f = await fixture(t, {
      list: async () => [binding],
      declaration: () => ({
        protocolVersion: 2,
        adapters: [{ id: contributionId, clientId, carriers: [carrier], operations: [] }],
      }),
      detectWithBinding: async () => ({ status: 'ready', binding }),
      describe: async () => ({ title }),
    });
    f.setSplitAuthority(pluginId, { instance });
    assert.deepEqual((await f.request()).json(), {
      readiness: { state: 'ready' },
      candidates: [
        {
          id: ref,
          label: title,
          clientId,
          installed: true,
          memberCarriers: [carrier],
          models: [],
          defaultCarrier: carrier,
          supportedCarriers: [carrier],
        },
      ],
    });
  });
}

test('member detection accepts an empty scan and rejects caller-selected search roots', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request({}, false)).statusCode, 401);
  assert.equal((await f.request({ projectRoot: '/request-supplied-root' })).statusCode, 400);
  assert.deepEqual((await f.request()).json(), { readiness: { state: 'ready' }, candidates: [] });
  assert.deepEqual(f.calls, []);
});

test('cold discovery waits before reading either the adapter list or the selected adapter', async (t) => {
  const pluginId = 'official.agent-codex';
  const contributionId = 'codex-app-server';
  const ref = 'plugin:' + pluginId + '/' + contributionId;
  const instance = {
    pluginId,
    pluginInstanceId: 'cold-instance',
    packageDigest: 'cold-bytes',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleState: 'installed',
  };
  const binding = {
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: 1,
  };
  const installation = Promise.withResolvers();
  const wait = createInitialPluginWaiter(installation.promise);
  const waiting = Promise.withResolvers();
  let waiters = 0;
  let ready = false;
  const f = await fixture(
    t,
    {
      list: async () => (ready ? [binding] : []),
      declaration: () => ({
        protocolVersion: 2,
        adapters: [{ id: contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] }],
      }),
      detectWithBinding: async () => (ready ? { status: 'ready', binding } : undefined),
      describe: async () => ({ title: 'Codex App Server' }),
    },
    undefined,
    undefined,
    (signal) => {
      if (++waiters === 2) waiting.resolve();
      return wait(signal);
    },
  );
  f.setSplitAuthority(pluginId, { instance });
  const requests = [f.request(), f.request({ adapterRef: ref })];
  try {
    await Promise.race([
      waiting.promise,
      ...requests.map((request) =>
        request.then(() => assert.fail('cold detection returned before initial activation')),
      ),
    ]);
  } finally {
    ready = true;
    installation.resolve('ready');
  }
  const [list, selected] = await Promise.all(requests);
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().readiness, { state: 'ready' });
  assert.deepEqual(
    list.json().candidates.map(({ id }) => id),
    [ref],
  );
  assert.equal(selected.statusCode, 200);
  assert.deepEqual(selected.json().readiness, { state: 'ready' });
  assert.deepEqual(
    selected.json().candidates.map(({ id }) => id),
    [contributionId],
  );
});

test('timed out or failed installation produces a retry state for empty discovery', async (t) => {
  const installation = Promise.withResolvers();
  const wait = createInitialPluginWaiter(installation.promise, 10);
  const f = await fixture(t, undefined, undefined, undefined, { waitForInitialPlugins: wait });
  const selected = { adapterRef: 'plugin:official.agent-codex/codex-app-server' };
  const [list, adapter] = await Promise.all([f.request(), f.request(selected)]);
  assert.equal(list.statusCode, 200);
  assert.equal(adapter.statusCode, 503);
  for (const response of [list, adapter]) {
    assert.deepEqual(response.json(), { readiness: { state: 'starting', action: 'retry' }, candidates: [] });
  }

  installation.resolve('failed');
  await installation.promise;
  assert.deepEqual((await f.request()).json(), {
    readiness: { state: 'failed', action: 'retry' },
    candidates: [],
  });
  assert.deepEqual((await f.request(selected)).json(), {
    readiness: { state: 'failed', action: 'retry' },
    candidates: [],
  });
});

test('the initial plugin waiter lets a disconnected request leave and returns synchronously when warm', async () => {
  const installation = Promise.withResolvers();
  const wait = createInitialPluginWaiter(installation.promise, 60_000);
  const request = new AbortController();
  const pending = wait(request.signal);
  request.abort();
  assert.equal(await pending, 'starting');

  installation.resolve('ready');
  await installation.promise;
  assert.equal(wait(new AbortController().signal), 'ready');
  assert.equal(wait(request.signal), 'starting');
});

test('member discovery projects ready declarations alongside scoped saved ACP and reports failures independently', async (t) => {
  const kimi = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const ref = 'plugin:official.agent-kimi/kimi';
  const failingRef = 'plugin:test.discovery/failing';
  const instance = {
    pluginId: kimi.pluginId,
    packageDigest: 'kimi-bytes',
    pluginInstanceId: 'kimi-instance',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const binding = {
    ref,
    packageDigest: instance.packageDigest,
    pluginInstanceId: instance.pluginInstanceId,
    lifecycleRevision: 1,
  };
  const probes = [];
  let enabled = true;
  const custom = {
    id: 'acp:saved',
    label: 'Saved ACP',
    clientId: 'acp',
    installed: true,
    models: [],
    acp: { command: 'fixture-acp', startupArgs: [] },
  };
  const f = await fixture(
    t,
    {
      list: async () => (enabled ? [{ ...binding, ref: failingRef }, binding] : []),
      async detectWithBinding(target, { refresh }) {
        probes.push({ target, refresh });
        if (target.pluginId === 'test.discovery') throw Error('failed fixture');
        assert.deepEqual(target, kimi);
        return { status: 'ready', version: '2.6.3', binding };
      },
      describe: async () => ({ title: 'Kimi Code' }),
      declaration: () => ({
        protocolVersion: 2,
        adapters: [{ id: 'kimi', clientId: 'kimi', carriers: ['cli', 'acp'], operations: [] }],
      }),
    },
    undefined,
    () => [custom],
  );
  f.setSplitAuthority(kimi.pluginId, { instance });
  const result = (await f.request({ refresh: true })).json();
  assert.deepEqual(result, {
    readiness: { state: 'ready' },
    candidates: [
      custom,
      {
        id: ref,
        label: 'Kimi Code',
        clientId: 'kimi',
        installed: true,
        memberCarriers: ['cli', 'acp'],
        models: [],
        defaultCarrier: 'cli',
        supportedCarriers: ['cli', 'acp'],
        acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] },
      },
    ],
    partialFailures: [{ id: failingRef, reason: 'probe_error' }],
  });
  assert.ok(probes.some(({ target, refresh }) => target.pluginId === kimi.pluginId && refresh));
  instance.lifecycleRevision++;
  const superseded = (await f.request()).json();
  assert.deepEqual(superseded.candidates, [custom]);
  // A replaced generation is a skip, not a probe failure: only the throwing probe is reported.
  assert.deepEqual(superseded.partialFailures.map(({ id }) => id).sort(), [failingRef]);
  enabled = false;
  assert.deepEqual((await f.request()).json().candidates, [custom]);
  assert.deepEqual(f.calls, []);
});

function statefulAdapters(entries) {
  const authorities = new Map();
  const bindings = new Map();
  const declarations = new Map();
  for (const entry of entries) {
    const instance = {
      pluginId: entry.pluginId,
      pluginInstanceId: entry.pluginId + '-instance',
      packageDigest: entry.pluginId + '-bytes',
      lifecycleRevision: 1,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
    };
    const binding = {
      ref: 'plugin:' + entry.pluginId + '/' + entry.contributionId,
      pluginInstanceId: instance.pluginInstanceId,
      packageDigest: instance.packageDigest,
      lifecycleRevision: 1,
    };
    authorities.set(entry.pluginId, { instance });
    bindings.set(binding.ref, { binding, entry });
    declarations.set(instance.pluginInstanceId, {
      protocolVersion: 2,
      adapters: [
        {
          id: entry.contributionId,
          clientId: entry.clientId,
          carriers: [entry.carrier ?? 'cli'],
          launchPlan: entry.launchPlan,
          operations: [],
        },
      ],
    });
  }
  return {
    authorities,
    runtime: {
      list: async () => [...bindings.values()].map(({ binding }) => binding),
      declaration: (instanceId) => declarations.get(instanceId),
      describe: async () => ({ title: 'Stateful fixture' }),
      async detectWithBinding(target) {
        const found = bindings.get('plugin:' + target.pluginId + '/' + target.contributionId);
        if (!found) return;
        if (found.entry.detect) return found.entry.detect();
        return { ...found.entry.state, binding: found.binding };
      },
    },
  };
}

function trustedBundledLoginEntry(overrides = {}) {
  const found = BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
    producer.adapterDeclaration.adapters.map((adapter) => ({ manifest, adapter })),
  ).find(({ adapter }) =>
    adapter.launchPlan?.some(
      ({ action, executable }) =>
        action === 'detect' &&
        executable.source === 'packageNode' &&
        executable.nativeInput?.command === adapter.clientId,
    ),
  );
  assert.ok(found, 'a bundled client must declare the same client id and native CLI');
  return {
    pluginId: found.manifest.pluginId,
    contributionId: found.adapter.id,
    clientId: found.adapter.clientId,
    carrier: found.adapter.carriers[0],
    launchPlan: found.adapter.launchPlan,
    ...overrides,
  };
}

test('aborting during the bounded startup wait returns a clean retry response', async (t) => {
  const f = await fixture(t, { list: async () => [] }, undefined, () => [], { initialPluginsStarting: () => true });
  const requestRaw = new EventEmitter();
  requestRaw.aborted = false;
  const replyRaw = new EventEmitter();
  replyRaw.destroyed = false;
  const logs = [];
  const request = {
    raw: requestRaw,
    log: {
      info: (...args) => logs.push(args),
      warn() {},
    },
  };
  const reply = { raw: replyRaw };
  const pending = f.readDetection(request, reply, 'owner', {}, '/test/project');
  setTimeout(() => requestRaw.emit('aborted'), 150);
  const result = await pending;
  assert.deepEqual(result, { readiness: { state: 'starting', action: 'retry' }, candidates: [] });
  assert.equal(requestRaw.listenerCount('aborted'), 0);
  assert.equal(replyRaw.listenerCount('close'), 0);
  assert.ok(logs.some(([fields]) => fields.event === 'agent-adapter-probe-summary'));
});

test('expected adapter states stay candidates while timeouts and probe errors degrade locally', async (t) => {
  const ready = statefulAdapters([
    {
      pluginId: 'fixture.installed',
      contributionId: 'installed',
      clientId: 'openai',
      state: { status: 'ready', version: '1.2.3' },
    },
    {
      pluginId: 'fixture.unreachable',
      contributionId: 'unreachable',
      clientId: 'anthropic',
      launchPlan: [{ action: 'detect', executable: { source: 'path', command: 'example-agent' }, args: ['--version'] }],
      state: { status: 'unavailable' },
    },
    {
      pluginId: 'fixture.missing',
      contributionId: 'missing',
      clientId: 'kimi',
      launchPlan: [
        {
          action: 'detect',
          executable: { source: 'packageNode', command: 'dist/helper.mjs', nativeInput: { command: 'fixture-cli' } },
        },
      ],
      state: { status: 'not-installed' },
    },
    {
      pluginId: 'fixture.login',
      contributionId: 'login',
      clientId: 'anthropic',
      state: { status: 'login-required' },
    },
    {
      pluginId: 'fixture.setup',
      contributionId: 'setup',
      clientId: 'google',
      state: { status: 'ready', requiresSetup: true },
    },
  ]);
  const f = await fixture(t, ready.runtime);
  for (const [pluginId, value] of ready.authorities) f.setSplitAuthority(pluginId, value);
  const expected = (await f.request()).json();
  assert.deepEqual(expected.readiness, { state: 'ready' });
  assert.equal(expected.partialFailures, undefined);
  assert.deepEqual(
    expected.candidates.map(({ id, installed, readiness }) => [id, installed, readiness?.status]),
    [
      ['plugin:fixture.installed/installed', true, undefined],
      ['plugin:fixture.unreachable/unreachable', false, 'unknown'],
      ['plugin:fixture.missing/missing', false, 'not_installed'],
      ['plugin:fixture.login/login', true, 'login_required'],
      ['plugin:fixture.setup/setup', true, undefined],
    ],
  );
  const failed = expected.candidates.find(({ id }) => id === 'plugin:fixture.unreachable/unreachable');
  assert.equal(failed.setupHint, 'example-agent --version');
  assert.equal(failed.setupTarget, 'inline');
  const missing = expected.candidates.find(({ id }) => id === 'plugin:fixture.missing/missing');
  assert.equal(missing.setupHint, 'fixture-cli');
  assert.equal(missing.setupTarget, 'inline');
  assert.equal(expected.candidates.find(({ id }) => id === 'plugin:fixture.setup/setup')?.requiresSetup, true);

  const degraded = statefulAdapters([
    {
      pluginId: 'fixture.ready',
      contributionId: 'ready',
      clientId: 'openai',
      state: { status: 'ready', version: '1.2.3' },
    },
    {
      pluginId: 'fixture.slow',
      contributionId: 'slow',
      clientId: 'kimi',
      detect: async () => {
        throw new DOMException('fixture-secret', 'TimeoutError');
      },
    },
    {
      pluginId: 'fixture.broken',
      contributionId: 'broken',
      clientId: 'anthropic',
      detect: async () => {
        throw new Error('fixture probe failed');
      },
    },
  ]);
  const g = await fixture(t, degraded.runtime);
  for (const [pluginId, value] of degraded.authorities) g.setSplitAuthority(pluginId, value);
  const result = (await g.request()).json();
  assert.deepEqual(result.readiness, { state: 'ready' });
  assert.deepEqual(
    result.candidates.map(({ id }) => id),
    ['plugin:fixture.ready/ready'],
  );
  assert.deepEqual(result.partialFailures, [
    { id: 'plugin:fixture.slow/slow', reason: 'timeout' },
    { id: 'plugin:fixture.broken/broken', reason: 'probe_error' },
  ]);
});

test('a trusted bundled login-required probe exposes the fixed copyable login command', async (t) => {
  const entry = trustedBundledLoginEntry({ state: { status: 'login-required', reason: 'auth_login_required' } });
  const adapters = statefulAdapters([entry]);
  const f = await fixture(t, adapters.runtime);
  for (const [pluginId, value] of adapters.authorities) f.setSplitAuthority(pluginId, value);
  const command = entry.clientId + ' auth login';
  const projection = (await f.request()).json();
  assert.deepEqual(projection.readiness, { state: 'ready' });
  assert.equal(projection.candidates.length, 1);
  const candidate = projection.candidates[0];
  assert.equal(candidate.installed, true);
  assert.equal(candidate.readiness.status, 'login_required');
  assert.equal(candidate.readiness.loginCommand, command);
  assert.ok(candidate.readiness.checkedAt > 0);
  const refreshed = (await f.request({ refresh: true })).json();
  assert.equal(refreshed.candidates[0].readiness.status, 'login_required');
  assert.equal(refreshed.candidates[0].readiness.loginCommand, command);
  assert.ok(refreshed.candidates[0].readiness.checkedAt > 0);
});

test('trusted bundled probes without the standard login reason expose no login command', async (t) => {
  for (const [scenario, state] of [
    ['ready with the login reason', { status: 'ready', reason: 'auth_login_required' }],
    ['unavailable with the login reason', { status: 'unavailable', reason: 'auth_login_required' }],
    ['login-required with another reason', { status: 'login-required', reason: 'other_reason' }],
    ['login-required without a reason', { status: 'login-required' }],
  ]) {
    const entry = trustedBundledLoginEntry({ state });
    const adapters = statefulAdapters([entry]);
    const f = await fixture(t, adapters.runtime);
    for (const [pluginId, value] of adapters.authorities) f.setSplitAuthority(pluginId, value);
    const candidate = (await f.request()).json().candidates[0];
    assert.equal(candidate.readiness?.loginCommand, undefined, scenario);
  }
});

test('a stranger plugin cannot forge a login command from its declaration or reason', async (t) => {
  const trusted = trustedBundledLoginEntry();
  const stranger = statefulAdapters([
    {
      pluginId: 'fixture.login',
      contributionId: 'login',
      clientId: trusted.clientId,
      carrier: 'cli',
      launchPlan: trusted.launchPlan,
      state: { status: 'login-required', reason: 'auth_login_required' },
    },
  ]);
  const forged = await fixture(t, stranger.runtime);
  for (const [pluginId, value] of stranger.authorities) forged.setSplitAuthority(pluginId, value);
  const strangerCandidate = (await forged.request()).json().candidates[0];
  assert.equal(strangerCandidate.readiness.status, 'login_required');
  assert.equal(strangerCandidate.readiness.loginCommand, undefined);

  const tamperedPlan = structuredClone(trusted.launchPlan);
  const detectPlan = tamperedPlan.find(({ action }) => action === 'detect');
  detectPlan.executable.nativeInput.command = 'forged-cli';
  const tampered = statefulAdapters([
    trustedBundledLoginEntry({
      state: { status: 'login-required', reason: 'auth_login_required' },
      launchPlan: tamperedPlan,
    }),
  ]);
  const g = await fixture(t, tampered.runtime);
  for (const [pluginId, value] of tampered.authorities) g.setSplitAuthority(pluginId, value);
  const trustedCandidate = (await g.request()).json().candidates[0];
  assert.equal(trustedCandidate.readiness.status, 'login_required');
  assert.equal(trustedCandidate.readiness.loginCommand, undefined);
});

test('structured probe and summary logs expose only bounded timings and identifiers', async (t) => {
  const logs = [];
  const logger = {
    level: 'info',
    stream: {
      write(line) {
        logs.push(JSON.parse(line));
      },
    },
  };
  const fixtureState = statefulAdapters([
    {
      pluginId: 'fixture.ready',
      contributionId: 'ready',
      clientId: 'openai',
      state: { status: 'ready', version: '1.2.3', configuredModel: 'fixture-model' },
    },
    {
      pluginId: 'fixture.slow',
      contributionId: 'slow',
      clientId: 'kimi',
      detect: async () => {
        throw new DOMException('fixture-secret', 'TimeoutError');
      },
    },
  ]);
  const f = await fixture(t, fixtureState.runtime, undefined, () => [], undefined, { logger });
  for (const [pluginId, value] of fixtureState.authorities) f.setSplitAuthority(pluginId, value);
  assert.equal((await f.request()).statusCode, 200);
  const probes = logs.filter(({ event }) => event === 'agent-adapter-probe');
  assert.equal(probes.length, 2);
  for (const probe of probes) {
    assert.equal(typeof probe.adapterRef, 'string');
    assert.equal(typeof probe.adapterId, 'string');
    assert.equal(typeof probe.clientId, 'string');
    assert.equal(typeof probe.durationMs, 'number');
    assert.ok(probe.durationMs >= 0);
  }
  assert.deepEqual(probes.map(({ adapterId, outcome }) => [adapterId, outcome]).sort(), [
    ['ready', 'ready'],
    ['slow', 'timeout'],
  ]);
  const summary = logs.find(({ event }) => event === 'agent-adapter-probe-summary');
  assert.ok(summary);
  assert.equal(typeof summary.totalDurationMs, 'number');
  assert.equal(typeof summary.readyCount, 'number');
  assert.equal(typeof summary.failureCount, 'number');
  assert.equal(summary.totalCount, 2);
  assert.equal(summary.readyCount, 1);
  assert.equal(summary.failureCount, 1);
  assert.equal(summary.candidateCount, 1);
  assert.equal(summary.readinessState, 'ready');
  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes('fixture-model'));
  assert.ok(!serialized.includes('fixture-secret'));
});

async function verifyDesktopOwnership(t, repacked) {
  const ref = 'plugin:official.agent-dsh/dsh';
  const command = 'C:/DSH/resources/runtime/cli/bin/dsh.cmd';
  const startupArgs = ['--profile', 'acp'];
  const saved = {
    id: 'acp:saved-dsh',
    label: 'DSH',
    clientId: 'acp',
    installed: true,
    models: [],
    acp: { command: 'fixture-acp', startupArgs: [] },
  };
  const instance = {
    pluginId: 'official.agent-dsh',
    pluginInstanceId: 'dsh-instance',
    packageDigest: 'sha512-fixture',
    lifecycleState: 'installed',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const binding = () => ({
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  });
  const provenance = repacked
    ? { kind: 'local-archive' }
    : { kind: 'catalog', catalogId: 'official.agent-dsh', packageName: '@clowder-ai/agent-dsh' };
  let compatible = true;
  let probes = 0;
  const desktopRefreshes = [];
  const f = await fixture(
    t,
    {
      list: async () => (instance.activationState === 'enabled' ? [binding()] : []),
      detectWithBinding: async (_target, { catalog }) => {
        probes++;
        assert.equal(catalog.pluginId, instance.pluginId);
        return { status: 'ready', binding: binding() };
      },
      describe: async () => ({ title: 'DSH' }),
      declaration: () => ({
        protocolVersion: 2,
        adapters: [{ id: 'dsh', clientId: 'acp', carriers: ['acp'], operations: [], implicitBinding: false }],
      }),
    },
    async ({ refresh } = {}) => {
      desktopRefreshes.push(refresh);
      return {
        command,
        startupArgs,
        state: compatible ? { status: 'ready', version: '0.2.0' } : { status: 'unavailable' },
      };
    },
    () => [saved],
  );
  f.setSplitAuthority(instance.pluginId, {
    instance,
    packageRecord: { packageDigest: instance.packageDigest, packageState: 'installed', provenance },
  });
  const enabled = (await f.request()).json();
  if (repacked) {
    assert.equal(await f.readDshConnectionGeneration(), undefined);
    assert.deepEqual(await f.readDshConnectionGenerationDetail(), { code: 'dsh_setup_plugin_source_untrusted' });
    assert.deepEqual(enabled.candidates, [saved]);
    assert.equal(enabled.partialFailures, undefined, 'an unavailable/repacked Desktop is a skip, not a probe failure');
    assert.equal((await f.request({ adapterRef: ref })).statusCode, 503);
    assert.deepEqual(f.calls, []);
    return;
  }
  assert.deepEqual(
    enabled.candidates.map(({ id }) => id),
    [saved.id, ref],
  );
  assert.equal(enabled.candidates.at(-1).acp.agentProvider, ref);
  assert.deepEqual((await f.prepareDsh({ runtimeId: 'dsh' })).json(), { error: 'dsh_setup_adapter_required' });
  const detections = probes;
  assert.equal((await f.prepareDsh({ runtimeId: ref })).statusCode, 422);
  assert.equal(probes, detections, 'preparation should reuse the just-detected adapter generation');
  assert.notEqual(desktopRefreshes.at(-1), true, 'preparation should not force a second Windows registry scan');

  const initialGeneration = await f.readDshConnectionGeneration();
  assert.ok(initialGeneration);
  instance.activationState = 'disabled';
  instance.runtimeState = 'stopped';
  instance.lifecycleRevision++;
  assert.equal(await f.readDshConnectionGeneration(), undefined);
  assert.deepEqual((await f.request()).json().candidates, [saved]);
  assert.deepEqual((await f.prepareDsh({ runtimeId: 'dsh' })).json(), { error: 'dsh_setup_adapter_required' });

  instance.activationState = 'enabled';
  instance.runtimeState = 'healthy';
  instance.lifecycleRevision++;
  const currentGeneration = await f.readDshConnectionGeneration();
  assert.ok(currentGeneration);
  assert.notEqual(currentGeneration, initialGeneration);
  assert.equal((await f.request()).json().candidates.at(-1).id, ref);
  compatible = false;
  const incompatible = (await f.request()).json();
  assert.deepEqual(incompatible.candidates, [saved]);
  assert.equal(incompatible.partialFailures, undefined, 'an unavailable Desktop is a skip, not a probe failure');
  assert.deepEqual(f.calls, []);
}

test('a compatible trusted DSH adapter owns Desktop onboarding across disable and enable', (t) =>
  verifyDesktopOwnership(t, false));

test('DSH connection generation detail distinguishes unbound, mismatched and untrusted adapter states', async (t) => {
  const ref = 'plugin:official.agent-dsh/dsh';
  const instance = {
    pluginId: 'official.agent-dsh',
    pluginInstanceId: 'detail-instance',
    packageDigest: 'sha512-detail',
    lifecycleState: 'installed',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const binding = {
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  };
  let listed = false;
  const f = await fixture(t, {
    list: async () => (listed ? [binding] : []),
    detectWithBinding: async () => ({ status: 'ready', version: '1.2.3', binding }),
    describe: async () => ({ title: 'DSH' }),
  });
  assert.deepEqual(await f.readDshConnectionGenerationDetail(), { code: 'dsh_setup_adapter_unbound' });
  assert.equal(await f.readDshConnectionGeneration(), undefined);

  listed = true;
  assert.deepEqual(await f.readDshConnectionGenerationDetail(), { code: 'dsh_setup_adapter_generation_mismatch' });
  assert.equal(await f.readDshConnectionGeneration(), undefined);

  // A stale authority record is a generation mismatch even if it still looks installed.
  f.setSplitAuthority(instance.pluginId, {
    instance: { ...instance, lifecycleRevision: 2 },
    packageRecord: {
      packageDigest: instance.packageDigest,
      packageState: 'installed',
      provenance: {
        kind: 'catalog',
        catalogId: officialDshClient.catalogId,
        packageName: officialDshClient.packageName,
      },
    },
  });
  assert.deepEqual(await f.readDshConnectionGenerationDetail(), { code: 'dsh_setup_adapter_generation_mismatch' });

  // Matching generation but a locally repacked source is not trusted.
  f.setSplitAuthority(instance.pluginId, {
    instance,
    packageRecord: {
      packageDigest: instance.packageDigest,
      packageState: 'installed',
      provenance: { kind: 'local-archive' },
    },
  });
  assert.deepEqual(await f.readDshConnectionGenerationDetail(), { code: 'dsh_setup_plugin_source_untrusted' });
  assert.equal(await f.readDshConnectionGeneration(), undefined);

  f.setSplitAuthority(instance.pluginId, {
    instance,
    packageRecord: {
      packageDigest: instance.packageDigest,
      packageState: 'installed',
      provenance: {
        kind: 'catalog',
        catalogId: officialDshClient.catalogId,
        packageName: officialDshClient.packageName,
      },
    },
  });
  const detail = await f.readDshConnectionGenerationDetail();
  assert.equal(detail.code, undefined);
  assert.equal(detail.generation, 'detail-instance:sha512-detail:1');
  assert.equal(await f.readDshConnectionGeneration(), detail.generation);
});

test('default Desktop preparation uses the current trusted source without a stale selection receipt', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = owner;
  });
  const source = { command: 'desktop-dsh.cmd', cwd: 'project', nativeHome: 'home', nativeCwd: 'home/profiles/desktop' };
  let calls = 0;
  registerDshSetupRoutes(app, {
    readDshAdapterDesktop: async () => ({ installed: true, dshDesktop: true, command: source.command }),
    resolveDesktopLaunch: async () => source,
    prepareDesktop: async (desktop, revision, provider, model, home) => {
      calls += 1;
      assert.deepEqual([desktop, revision, provider, model, home], [source, undefined, undefined, undefined, undefined]);
      return {
        id: 'first-run',
        provider: 'desktop',
        model: 'recommended',
        launch: { command: source.command, args: ['--profile', 'acp'], env: { DSH_HOME: 'managed' } },
      };
    },
    audit: async () => {},
  });
  const prepare = (payload) =>
    app.inject({
      method: 'POST',
      url: '/api/cats/dsh-setup/prepare',
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:3004' },
      payload,
    });
  const defaultRequest = { runtimeId: dshDesktopAdapterRef, useCurrentDesktop: true };
  assert.equal((await prepare({ ...defaultRequest, runtimeId: 'custom' })).statusCode, 400);
  assert.equal((await prepare({ ...defaultRequest, memberId: 'other' })).statusCode, 400);
  const response = await prepare(defaultRequest);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().model, 'recommended');
  assert.equal(calls, 1);
});

test('a local DSH archive cannot claim the official Desktop discovery entry', (t) => verifyDesktopOwnership(t, true));

test('selected stable detection keeps the external candidate shape and rejects a replaced generation', async (t) => {
  const ref = 'plugin:portable.fixture/skill';
  const instance = {
    pluginId: 'portable.fixture',
    pluginInstanceId: 'portable-instance',
    packageDigest: 'sha512-fixture',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleState: 'installed',
  };
  const binding = {
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  };
  let replaced = false;
  const f = await fixture(t, {
    list: async () => [],
    detectWithBinding: async () => ({ status: 'ready', version: '1.2.3', binding }),
    describe: async () => {
      if (replaced) instance.lifecycleRevision++;
      return { title: 'Portable Fixture' };
    },
  });
  f.setSplitAuthority(instance.pluginId, { instance });
  const selected = await f.request({ adapterRef: ref });
  assert.equal(selected.statusCode, 200, selected.payload);
  assert.deepEqual(selected.json(), {
    readiness: { state: 'ready' },
    candidates: [{ id: 'skill', label: 'Portable Fixture', state: { status: 'ready', version: '1.2.3' } }],
    adapterOrigin: binding,
  });
  replaced = true;
  const superseded = await f.request({ adapterRef: ref });
  assert.equal(superseded.statusCode, 503);
  assert.deepEqual(superseded.json(), { readiness: { state: 'unavailable' }, candidates: [] });
});

test('native runtime compatibility discovery forwards the current operator and keeps the official Desktop candidate', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const official = { id: 'plugin:official.agent-dsh/dsh', dshDesktop: true };
  const nativeDesktop = { id: 'dsh', dshDesktop: true };
  const saved = { id: 'acp:saved' };
  let scans = 0;
  await app.register(catsRoutes, {
    dshDesktopOnboardingOwned: async () => true,
    nativeRuntimeDiscovery: async (projectRoot, refresh, request, reply, operator) => {
      assert.ok(projectRoot);
      assert.equal(refresh, true);
      assert.equal(request.method, 'GET');
      assert.equal(reply.request, request);
      assert.equal(operator, 'catalog-fixture');
      scans++;
      return { authenticationStatus: 'local_checked', runtimes: [nativeDesktop, official, saved] };
    },
  });
  const url = '/api/cats/native-runtimes?refresh=1';
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal(scans, 0);
  const authed = await app.inject({ url, headers: { 'x-cat-cafe-user': 'catalog-fixture' } });
  assert.equal(authed.statusCode, 200, authed.body);
  assert.deepEqual(authed.json(), { authenticationStatus: 'local_checked', runtimes: [official, saved] });
  assert.equal(scans, 1);
});

test('an empty automatic scan wakes on the priority group and reflects its actual bindings', async (t) => {
  const bundled = allBundledRuntime();
  let starting = true;
  let waits = 0;
  const f = await fixture(
    t,
    { ...bundled.runtime, list: async () => (starting ? [] : bundled.bindings) },
    undefined,
    () => [],
    {
      initialPluginsStarting: () => starting,
      waitForInitialPlugins: async (signal) => {
        assert.equal(signal.aborted, false);
        waits++;
        starting = false;
        return 'ready';
      },
    },
  );
  for (const [pluginId, value] of bundled.authorities) f.setSplitAuthority(pluginId, value);
  const response = await f.request({ refresh: false });
  assert.equal(waits, 1);
  assert.deepEqual(response.json().readiness, { state: 'ready' });
  assert.equal(response.json().candidates.length, bundled.authorities.size - 1);
  assert.ok(response.json().candidates.every((client) => !client.installed));
});

test('initial plugin startup only holds detection for the bounded startup window', async (t) => {
  let starting = true;
  let listCalls = 0;
  const f = await fixture(
    t,
    {
      list: async () => {
        listCalls++;
        return [];
      },
    },
    undefined,
    undefined,
    { initialPluginsStarting: () => starting },
  );
  const startedAt = performance.now();
  const pending = (await f.request()).json();
  const elapsedMs = performance.now() - startedAt;
  assert.deepEqual(pending, { readiness: { state: 'starting', action: 'retry' }, candidates: [] });
  assert.ok(elapsedMs >= 400 && elapsedMs < 1_000, `the bounded startup poll took ${elapsedMs}ms`);
  assert.ok(listCalls > 0, 'the active adapter list is read while startup is still settling');
  starting = false;
  assert.deepEqual((await f.request()).json(), { readiness: { state: 'ready' }, candidates: [] });
});

test('active bundled adapters bypass unrelated initial plugin startup', async (t) => {
  const bundled = allBundledRuntime();
  let startingCalls = 0;
  const f = await fixture(t, bundled.runtime, undefined, () => [], {
    initialPluginsStarting: () => {
      startingCalls++;
      return true;
    },
  });
  for (const [pluginId, value] of bundled.authorities) f.setSplitAuthority(pluginId, value);
  const startedAt = performance.now();
  const response = await f.request();
  const elapsed = performance.now() - startedAt;
  assert.equal(response.statusCode, 200, response.payload);
  assert.ok(elapsed < 200, `all-active discovery took ${elapsed}ms`);
  const body = response.json();
  assert.deepEqual(body.readiness, { state: 'ready' });
  // A Desktop adapter that the Host cannot project stays a skip, not a false candidate.
  assert.equal(body.candidates.length, bundled.authorities.size - 1);
  const codeAgent = body.candidates.filter(({ clientId }) => clientId === 'codeagent');
  assert.equal(codeAgent.length, 1);
  assert.deepEqual(codeAgent[0].carrierRefs, {
    app_server: 'plugin:official.agent-codeagent/codeagent',
    cli: 'plugin:official.agent-codeagent/codeagent-cli',
  });
  assert.ok(startingCalls > 0);
});

test('partial active bundled adapters are probed during startup instead of cleared', async (t) => {
  const pluginId = 'official.agent-codex';
  const contributionId = 'codex-app-server';
  const ref = sessionImplementationKey({ pluginId, contributionId });
  const instance = {
    pluginId,
    pluginInstanceId: 'codex-app-server-instance',
    packageDigest: 'codex-app-server-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const binding = {
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  };
  let detected = 0;
  const f = await fixture(
    t,
    {
      list: async () => [binding],
      declaration: () => ({
        protocolVersion: 2,
        adapters: [{ id: contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] }],
      }),
      describe: async () => ({ title: 'Codex App Server' }),
      async detectWithBinding(target) {
        detected++;
        assert.deepEqual(target, { pluginId, contributionId });
        return { status: 'ready', binding };
      },
    },
    undefined,
    () => [],
    { initialPluginsStarting: () => true },
  );
  f.setSplitAuthority(pluginId, { instance });
  const startedAt = performance.now();
  const response = await f.request();
  const elapsed = performance.now() - startedAt;
  assert.equal(response.statusCode, 200, response.payload);
  assert.ok(elapsed < 150, `partial-active discovery took ${elapsed}ms`);
  const body = response.json();
  assert.deepEqual(body.readiness, { state: 'starting', action: 'retry' });
  assert.deepEqual(
    body.candidates.map(({ id }) => id),
    [ref],
  );
  assert.equal(detected, 1);
});

test('selected adapter probes immediately when it is already active during startup', async (t) => {
  const pluginId = 'official.agent-codex';
  const contributionId = 'codex-app-server';
  const ref = sessionImplementationKey({ pluginId, contributionId });
  const instance = {
    pluginId,
    pluginInstanceId: 'codex-selected-startup-instance',
    packageDigest: 'codex-selected-startup-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const binding = {
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  };
  let waiterCalls = 0;
  const f = await fixture(
    t,
    {
      list: async () => [binding],
      declaration: () => ({
        protocolVersion: 2,
        adapters: [{ id: contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] }],
      }),
      describe: async () => ({ title: 'Codex App Server' }),
      detectWithBinding: async () => ({ status: 'ready', binding }),
    },
    undefined,
    () => [],
    {
      initialPluginsStarting: () => true,
      waitForInitialPlugins: () => {
        waiterCalls++;
        return new Promise(() => {});
      },
    },
  );
  f.setSplitAuthority(pluginId, { instance });
  const response = await f.request({ adapterRef: ref });
  assert.equal(response.statusCode, 200, response.payload);
  assert.deepEqual(response.json().readiness, { state: 'ready' });
  assert.equal(waiterCalls, 0);
});

test('probes run concurrently and one hung probe is reported as a bounded timeout', async (t) => {
  const fast = { pluginId: 'official.agent-codex', contributionId: 'codex-app-server' };
  const fastRef = 'plugin:' + fast.pluginId + '/' + fast.contributionId;
  const slow = { pluginId: 'test.slow-probe', contributionId: 'slow' };
  const slowRef = 'plugin:' + slow.pluginId + '/' + slow.contributionId;
  const makeInstance = (target) => ({
    pluginId: target.pluginId,
    pluginInstanceId: target.contributionId + '-instance',
    packageDigest: target.contributionId + '-bytes',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleState: 'installed',
  });
  const fastInstance = makeInstance(fast);
  const slowInstance = makeInstance(slow);
  const makeBinding = (target, instance) => ({
    ref: 'plugin:' + target.pluginId + '/' + target.contributionId,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  });
  const fastBinding = makeBinding(fast, fastInstance);
  const slowBinding = makeBinding(slow, slowInstance);
  const declaration = {
    protocolVersion: 2,
    adapters: [
      { id: fast.contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] },
      { id: slow.contributionId, clientId: 'acp', carriers: ['acp'], operations: [] },
    ],
  };
  const started = performance.now();
  const f = await fixture(
    t,
    {
      list: async () => [fastBinding, slowBinding],
      declaration: () => declaration,
      describe: async (target) => ({ title: target.contributionId === 'slow' ? 'Slow Probe' : 'Codex App Server' }),
      async detectWithBinding(target, { signal }) {
        if (target.pluginId === 'official.agent-codex') return { status: 'ready', binding: fastBinding };
        // A hung adapter probe: only the per-probe deadline releases it.
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { status: 'ready', binding: slowBinding };
      },
    },
    undefined,
    undefined,
    undefined,
    { probeTimeoutMs: 200 },
  );
  f.setSplitAuthority(fast.pluginId, { instance: fastInstance });
  f.setSplitAuthority(slow.pluginId, { instance: slowInstance });
  const result = (await f.request()).json();
  const elapsedMs = performance.now() - started;
  assert.ok(
    elapsedMs < 1_000,
    `detection must bound a hung probe without waiting for the setup budget (took ${elapsedMs}ms)`,
  );
  assert.deepEqual(
    result.candidates.map(({ id }) => id),
    [fastRef],
    'the healthy candidate is still returned while the hung probe is bounded',
  );
  assert.deepEqual(result.partialFailures, [{ id: slowRef, reason: 'timeout' }]);
  assert.deepEqual(
    result.readiness,
    { state: 'ready' },
    'a usable candidate keeps readiness ready even when another probe times out',
  );
});

test('an unavailable declared adapter is a truthful candidate, never a partial failure', async (t) => {
  const target = { pluginId: 'official.agent-codex', contributionId: 'codex-app-server' };
  const ref = 'plugin:' + target.pluginId + '/' + target.contributionId;
  const instance = {
    pluginId: target.pluginId,
    pluginInstanceId: 'codex-instance',
    packageDigest: 'codex-bytes',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleState: 'installed',
  };
  const binding = {
    ref,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    lifecycleRevision: instance.lifecycleRevision,
  };
  const f = await fixture(t, {
    list: async () => [binding],
    declaration: () => ({
      protocolVersion: 2,
      adapters: [{ id: target.contributionId, clientId: 'openai', carriers: ['app_server'], operations: [] }],
    }),
    detectWithBinding: async () => ({ status: 'unavailable', binding }),
    describe: async () => ({ title: 'Codex App Server' }),
  });
  f.setSplitAuthority(target.pluginId, { instance });
  const result = (await f.request()).json();
  assert.equal(result.candidates[0].readiness.status, 'unknown');
  assert.ok(result.candidates[0].readiness.checkedAt > 0);
  assert.deepEqual(result.candidates, [
    {
      id: ref,
      label: 'Codex App Server',
      clientId: 'openai',
      memberCarriers: ['app_server'],
      readiness: result.candidates[0].readiness,
      installed: false,
      models: [],
      defaultCarrier: 'app_server',
      supportedCarriers: ['app_server'],
    },
  ]);
  assert.equal(result.partialFailures, undefined, 'unavailable is an observation, not a probe failure');
});
