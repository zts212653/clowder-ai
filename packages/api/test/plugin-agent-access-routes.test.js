import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { currentPluginOwnerRequestContext } from '../dist/domains/plugin/carrier/plugin-owner-request-context.js';
import { registerAgentAccessRoutes } from '../dist/routes/agent-access-routes.js';
import { registerDshSetupRoutes } from '../dist/routes/dsh-setup-route.js';

async function fixture(t, agentAdapters, findDshDesktop) {
  const app = Fastify();
  t.after(() => app.close());
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session-user'];
  });
  const instance = {
    pluginId: 'official.agent-access',
    pluginInstanceId: 'agent-access-instance',
    packageDigest: 'sha512-before',
    lifecycleState: 'installed',
    activationState: 'enabled',
    configReadiness: 'ready',
    runtimeState: 'healthy',
    lifecycleRevision: 8,
  };
  let authority;
  const splitAuthorities = new Map();
  const calls = [];
  let invoke = async () => ({
    candidates: [{ id: 'codex', label: 'Codex', clientId: 'openai', installed: true, models: [] }],
  });
  const routes = registerAgentAccessRoutes(app, {
    inventory: {
      readCurrentAuthority: async (id) => (id === instance.pluginId ? authority : splitAuthorities.get(id)),
    },
    agentAdapters,
    findDshDesktop,
    runtime: {
      attemptInvoke: async (...args) => {
        calls.push(args);
        return { status: 'returned', value: await invoke(...args) };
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
    prepareDsh: (payload) =>
      app.inject({
        method: 'POST',
        url: '/api/cats/dsh-setup/prepare',
        remoteAddress: '127.0.0.1',
        headers: { host: 'localhost:3004', 'x-test-session-user': owner },
        payload: { revision: 'a'.repeat(64), provider: 'fixture', model: 'fixture', ...payload },
      }),
    setSplitAuthority: (id, value) => splitAuthorities.set(id, value),
    setState: (overrides = {}, manifest = {}) => {
      const next = { ...instance, ...overrides };
      authority = { instance: next, packageRecord: { manifest } };
    },
    setInvoke: (run) => {
      invoke = run;
    },
  };
}

test('Agent access detection distinguishes package availability from a successful empty scan', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request({}, false)).statusCode, 401);
  assert.deepEqual((await f.request()).json(), { readiness: { state: 'missing', action: 'install' }, candidates: [] });
  for (const [overrides, expected] of [
    [{ activationState: 'disabled' }, { state: 'disabled', action: 'enable' }],
    [{ runtimeState: 'stopped' }, { state: 'starting' }],
    [{ runtimeState: 'crashed' }, { state: 'failed', action: 'repair' }],
  ]) {
    f.setState(overrides);
    assert.deepEqual((await f.request()).json(), { readiness: expected, candidates: [] });
  }
  f.setState({}, null);
  assert.deepEqual((await f.request()).json(), {
    readiness: { state: 'incompatible', action: 'repair' },
    candidates: [],
  });
  assert.equal(f.calls.length, 0);
  f.setState();
  assert.equal((await f.request({ projectRoot: '/user-supplied-root' })).statusCode, 400);
  const refresh = await f.request({ refresh: true });
  assert.equal(refresh.statusCode, 200, refresh.payload);
  assert.equal(refresh.json().candidates[0].id, 'codex');
  assert.deepEqual(f.calls, [['agent-access-instance', 'detect', { refresh: true }]]);
  f.setInvoke(async () => ({ candidates: [] }));
  assert.deepEqual((await f.request()).json(), { readiness: { state: 'ready' }, candidates: [] });
});

test('Agent access refuses a detection result from a replaced package generation', async (t) => {
  const f = await fixture(t);
  f.setState();
  f.setInvoke(async () => {
    f.setState({ packageDigest: 'sha512-after', lifecycleRevision: 9 });
    return { candidates: [{ id: 'from-old-package', label: 'Old', clientId: 'openai', installed: true, models: [] }] };
  });
  assert.deepEqual((await f.request()).json(), { readiness: { state: 'starting' }, candidates: [] });
});

test('member detection keeps the legacy Desktop descriptor while listing only active split adapters', async (t) => {
  const kimiRef = 'plugin:official.agent-kimi/kimi';
  const kimi = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const failingRef = 'plugin:test.discovery/failing';
  const calls = [];
  let enabled = true;
  const f = await fixture(t, {
    list: async () => (enabled ? [{ ref: failingRef }, { ref: kimiRef }] : []),
    detect: async (ref, { refresh }) => {
      calls.push({ ref, refresh });
      if (ref.pluginId === 'test.discovery') throw new Error('adapter probe failed');
      assert.deepEqual(ref, kimi);
      return { candidates: [{ id: 'kimi', label: 'Kimi Code', state: { status: 'ready', version: '2.6.3' } }] };
    },
  });
  const desktop = {
    id: 'dsh-desktop',
    label: 'DSH Desktop',
    clientId: 'acp',
    installed: true,
    models: [],
    dshDesktop: true,
    dshSetupSupported: true,
    acp: { command: 'C:/DSH/resources/runtime/cli/bin/dsh.cmd', startupArgs: ['--profile', 'acp'] },
  };
  const legacyKimi = { id: 'kimi', label: 'Kimi', clientId: 'kimi', installed: true, models: [] };
  const legacyCodex = { id: 'codex', label: 'Codex', clientId: 'openai', installed: true, models: [] };
  const legacyCandidates = [legacyKimi, legacyCodex, desktop];
  const splitAuthority = (id, provenance, activationState, lifecycleState = 'installed') => ({
    instance: { pluginId: `official.agent-${id}`, lifecycleState, activationState },
    packageRecord: { provenance },
  });
  const catalog = (id) => ({
    kind: 'catalog',
    catalogId: `official.agent-${id}`,
    packageName: `@clowder-ai/agent-${id}`,
  });
  f.setState();
  f.setInvoke(async () => ({ candidates: legacyCandidates, partialFailures: [{ id: 'legacy-failure' }] }));
  enabled = false;
  f.setSplitAuthority(kimi.pluginId, splitAuthority('kimi', { kind: 'local-archive' }, 'disabled'));
  assert.deepEqual((await f.request()).json().candidates, legacyCandidates);
  enabled = true;
  f.setSplitAuthority(kimi.pluginId, splitAuthority('kimi', catalog('kimi'), 'enabled'));
  f.setSplitAuthority('official.agent-codex', splitAuthority('codex', catalog('codex'), 'disabled'));
  const result = (await f.request({ refresh: true })).json();
  assert.deepEqual(result.readiness, { state: 'ready' });
  assert.deepEqual(result.candidates, [
    desktop,
    {
      id: kimiRef,
      label: 'Kimi Code',
      clientId: 'acp',
      installed: true,
      models: [],
      acp: { agentProvider: kimiRef, command: 'plugin-agent', startupArgs: [] },
    },
  ]);
  assert.deepEqual(result.partialFailures, [{ id: 'legacy-failure' }, { id: failingRef }]);
  assert.ok(calls.some((call) => call.ref.contributionId === 'kimi' && call.refresh));
  enabled = false;
  f.setSplitAuthority(kimi.pluginId, splitAuthority('kimi', catalog('kimi'), 'disabled'));
  assert.deepEqual((await f.request()).json().candidates, [desktop]);
  assert.equal(calls.filter((call) => call.ref.contributionId === 'kimi').length, 1);

  f.setSplitAuthority(kimi.pluginId, splitAuthority('kimi', catalog('kimi'), 'disabled', 'retired'));
  assert.deepEqual((await f.request()).json().candidates, [legacyKimi, desktop]);
});

test('a compatible trusted DSH adapter replaces legacy Desktop onboarding and stays selected across disable and enable', async (t) => {
  const ref = 'plugin:official.agent-dsh/dsh';
  const command = 'C:/DSH/resources/runtime/cli/bin/dsh.cmd';
  const startupArgs = ['--profile', 'acp'];
  const legacy = {
    id: 'dsh',
    label: 'DSH Desktop',
    clientId: 'acp',
    installed: true,
    dshDesktop: true,
    command,
    models: [],
  };
  const saved = {
    id: 'acp:saved-dsh',
    label: 'DSH',
    clientId: 'acp',
    installed: true,
    onboardingEligible: false,
    models: [],
  };
  const sdk = { id: 'claude', label: 'Claude', clientId: 'anthropic', installed: true, models: [] };
  const instance = {
    pluginId: 'official.agent-dsh',
    pluginInstanceId: 'dsh-instance',
    packageDigest: 'sha512-fixture',
    lifecycleState: 'installed',
    lifecycleRevision: 1,
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const provenance = { kind: 'catalog', catalogId: 'official.agent-dsh', packageName: '@clowder-ai/agent-dsh' };
  let compatible = true;
  let legacyDesktopScans = 0;
  const f = await fixture(
    t,
    {
      list: async () => (instance.activationState === 'enabled' ? [{ ref }] : []),
      detect: async () => ({ binding: { ...instance }, candidates: [{ id: 'dsh', state: { status: 'ready' } }] }),
    },
    async () =>
      compatible
        ? { command, startupArgs, state: { status: 'ready', version: 'fixture' } }
        : { state: { status: 'unavailable', reason: 'dsh_desktop_version_unsupported' } },
  );
  f.setState();
  f.setInvoke(async (legacyInstance) => {
    const skip = currentPluginOwnerRequestContext(legacyInstance)?.dshDesktopAdapterRequired;
    if (!skip) legacyDesktopScans++;
    return { candidates: [...(!skip ? [legacy] : []), saved, sdk] };
  });
  f.setSplitAuthority(instance.pluginId, { instance, packageRecord: { provenance } });
  const enabled = (await f.request()).json().candidates;
  assert.deepEqual(
    enabled.map(({ id }) => id),
    [saved.id, sdk.id, ref],
  );
  assert.equal(enabled.at(-1).acp.agentProvider, ref);
  assert.equal(legacyDesktopScans, 0);
  assert.deepEqual((await f.prepareDsh({ runtimeId: 'dsh' })).json(), { error: 'dsh_setup_adapter_required' });
  instance.activationState = 'disabled';
  instance.runtimeState = 'stopped';
  instance.lifecycleRevision++;
  assert.deepEqual(
    (await f.request()).json().candidates.map(({ id }) => id),
    [saved.id, sdk.id],
  );
  assert.deepEqual((await f.prepareDsh({ runtimeId: 'dsh' })).json(), { error: 'dsh_setup_adapter_required' });
  assert.equal(legacyDesktopScans, 0);
  instance.activationState = 'enabled';
  instance.runtimeState = 'healthy';
  instance.lifecycleRevision++;
  assert.equal((await f.request()).json().candidates.at(-1).id, ref);
  compatible = false;
  assert.deepEqual(
    (await f.request()).json().candidates.map(({ id }) => id),
    [legacy.id, saved.id, sdk.id],
  );
  assert.equal(legacyDesktopScans, 1);
});
