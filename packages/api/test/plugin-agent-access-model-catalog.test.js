import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { createRuntimeModelCatalog } from '../dist/domains/plugin/declared/agent-adapter/agent-model-catalog.js';
import { registerRuntimeCatalogRoute } from '../dist/routes/runtime-catalog-route.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const codex = { pluginId: 'official.agent-codex', contributionId: 'codex' };

test('disabled Codex catalog has no generation and never starts a probe', async () => {
  const { discoverModelCatalog, modelCatalogGeneration } = createRuntimeModelCatalog({
    async defaultCatalog(clientId) {
      assert.equal(clientId, 'openai');
    },
    async catalogGeneration() {
      assert.fail('no enabled catalog was selected');
    },
    async catalog() {
      assert.fail('disabled catalog is outside the native scope');
    },
  });
  assert.equal(await modelCatalogGeneration({ clientId: 'openai' }), undefined);
  assert.equal(
    await discoverModelCatalog({
      kind: 'codex',
      catalogClient: 'openai',
      command: 'codex',
      args: [],
      cwd: '/workspace',
    }),
    undefined,
  );
});

test('Codex directory uses only the current official contribution and passes no account or startup data', async () => {
  const result = { status: 'live', models: [{ value: 'a', label: 'A', efforts: [{ value: 'low', label: 'low' }] }] };
  let calls = 0;
  const { discoverModelCatalog, modelCatalogGeneration } = createRuntimeModelCatalog({
    async defaultCatalog(clientId) {
      assert.equal(clientId, 'openai');
      return codex;
    },
    async catalogGeneration(ref) {
      assert.deepEqual(ref, codex);
      return 'official-codex:1';
    },
    async catalog(ref, target) {
      assert.deepEqual(ref, codex);
      assert.deepEqual(target, {
        cwd: '/workspace',
        command: '/resolved/codex',
        model: 'a',
        generation: 'official-codex:1',
      });
      calls++;
      return result;
    },
  });
  const target = {
    kind: 'codex',
    catalogClient: 'openai',
    command: '/resolved/codex',
    args: ['--ignored'],
    cwd: '/workspace',
    model: 'a',
    env: { PRIVATE: 'test' },
  };
  assert.equal(await modelCatalogGeneration({ clientId: 'openai' }), 'official-codex:1');
  assert.deepEqual(await discoverModelCatalog(target), result);
  assert.equal(await discoverModelCatalog({ ...target, generation: 'obsolete' }), undefined);
  assert.equal(calls, 1);
});

function runtimeFixture() {
  return {
    id: 'codex',
    clientId: 'openai',
    installed: true,
    command: 'codex',
    models: ['configured-a'],
    modelCatalog: [],
    configuredModel: 'configured-a',
  };
}

test('runtime-models does not launch Codex, Claude or ACP probes when the package is unavailable', async () => {
  let probes = 0;
  const app = Fastify();
  registerRuntimeCatalogRoute(app, {
    discoverRuntimes: async () => ({
      runtimes: [
        runtimeFixture(),
        { ...runtimeFixture(), id: 'claude', clientId: 'anthropic', command: 'clowder-test-never-launch' },
        { ...runtimeFixture(), id: 'test-acp', command: 'clowder-test-never-launch' },
      ],
    }),
    modelCatalogGeneration: async () => undefined,
    discoverModelCatalog: async () => {
      probes++;
      return { status: 'live', models: [{ value: 'plugin-a', label: 'Plugin A' }] };
    },
  });
  try {
    for (const runtimeId of ['codex', 'claude', 'test-acp']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/cats/runtime-models',
        headers: { 'x-cat-cafe-user': 'test' },
        payload: { runtimeId },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().message, 'plugin_unavailable');
      assert.deepEqual(response.json().models, [{ value: 'configured-a', label: 'configured-a' }]);
    }
    assert.equal(probes, 0);
  } finally {
    await app.close();
  }
});

test('runtime-models uses active package discovery and keys cache by generation', async () => {
  let generation = 'inst-1:digest-1:1';
  let probes = 0;
  const app = Fastify();
  registerRuntimeCatalogRoute(app, {
    discoverRuntimes: async () => ({ runtimes: [runtimeFixture()] }),
    modelCatalogGeneration: async () => generation,
    discoverModelCatalog: async () => {
      probes++;
      return { status: 'live', models: [{ value: `plugin-${probes}`, label: 'Plugin' }] };
    },
  });
  const request = () =>
    app.inject({
      method: 'POST',
      url: '/api/cats/runtime-models',
      headers: { 'x-cat-cafe-user': 'test' },
      payload: { runtimeId: 'codex' },
    });
  try {
    assert.equal((await request()).json().models[0].value, 'plugin-1');
    assert.equal((await request()).json().models[0].value, 'plugin-1');
    assert.equal(probes, 1);
    generation = 'inst-1:digest-1:2';
    assert.equal((await request()).json().models[0].value, 'plugin-2');
    assert.equal(probes, 2);
  } finally {
    await app.close();
  }
});

test('Claude model discovery uses only the official V2 generation and publishes configured model and effort evidence', async () => {
  const official = { pluginId: 'official.agent-claude-code', contributionId: 'claude-sdk' };
  const target = {
    kind: 'claude',
    catalogClient: 'anthropic',
    command: '/resolved/claude',
    args: [],
    cwd: '/workspace',
    model: 'sonnet[1m]',
  };
  let generation = 'official-claude:1';
  let calls = 0;
  const expected = {
    status: 'live',
    models: [{ value: 'sonnet', label: 'Sonnet', resolvedModel: 'claude-sonnet-5' }],
    defaultModel: 'sonnet[1m]',
    defaultEffort: 'high',
    selectedModel: 'sonnet[1m]',
    selectedEffort: 'high',
    defaultEffortSource: 'tool_config',
  };
  const claude = {
    async defaultCatalog(clientId) {
      assert.equal(clientId, 'anthropic');
      return official;
    },
    catalogGeneration: async (ref) => {
      assert.deepEqual(ref, official);
      return generation;
    },
    catalog: async (ref, input) => {
      calls++;
      assert.deepEqual(ref, official);
      assert.deepEqual(input, {
        command: target.command,
        cwd: target.cwd,
        model: target.model,
        generation: 'official-claude:1',
      });
      return expected;
    },
  };
  const { modelCatalogGeneration: read, discoverModelCatalog: discover } = createRuntimeModelCatalog(claude);
  assert.equal(await read({ clientId: 'anthropic' }), generation);
  assert.deepEqual(await discover({ ...target, generation }), expected);
  assert.equal(await discover({ ...target, generation: 'obsolete' }), undefined);
  assert.equal(calls, 1);
  generation = undefined;
  assert.equal(await discover(target), undefined);
  assert.equal(calls, 1);
});

test('Claude discards metadata if its own generation changes after the probe starts', async () => {
  let generation = 'provider-1';
  const { discoverModelCatalog: discover } = createRuntimeModelCatalog({
    async defaultCatalog() {
      return { pluginId: 'official.agent-claude-code', contributionId: 'claude-sdk' };
    },
    catalogGeneration: async () => generation,
    async catalog() {
      generation = 'provider-2';
      return { status: 'live', models: [{ value: 'stale', label: 'Stale' }] };
    },
  });
  await assert.rejects(
    discover({
      kind: 'claude',
      catalogClient: 'anthropic',
      command: 'never-launch',
      args: [],
      cwd: '/workspace',
      generation,
    }),
    /session_implementation_unavailable/,
  );
});

test('enabled verified declarations keep the SDK catalog and group canonical and legacy refs of one contribution', async (t) => {
  const fixtures = [
    {
      pluginId: 'official.agent-codex',
      clientId: 'openai',
      ids: ['codex', 'codex-app-server'],
      carriers: ['app_server', 'cli'],
      legacyRef: 'plugin:official.agent-codex/codex-app-server',
      expected: 'codex',
    },
    {
      pluginId: 'official.agent-claude-code',
      clientId: 'anthropic',
      ids: ['claude-code', 'claude-sdk'],
      carriers: ['sdk', 'cli'],
      legacyRef: 'plugin:official.agent-claude-code/claude-sdk',
      expected: 'claude-code',
    },
  ];
  const registrations = new Map();
  const access = createAgentAdapterV2Access(
    {
      async readCurrentAuthority(pluginId) {
        return registrations.get(pluginId)?.admission;
      },
    },
    {
      agentAdapterV2(instanceId) {
        return registrations.get(instanceId)?.declaration;
      },
      operationActivationSignal(instanceId) {
        return registrations.get(instanceId)?.activation.signal;
      },
      invoke() {
        assert.fail('catalog selection must never start a Worker operation');
      },
    },
    () => async () => assert.fail('catalog selection must never invoke a native operation'),
  );
  const registry = new SessionImplementationRegistry();
  for (const { pluginId, clientId, ids, carriers, legacyRef, expected } of fixtures) {
    const partial = ids.map((id) => officialAgentArchiveFixture(pluginId, id));
    for (const { declaration } of partial) {
      assert.equal(declaration.id, expected);
      assert.deepEqual(declaration, partial[0].declaration);
    }
    assert.deepEqual([...partial[0].declaration.carriers].sort(), [...carriers].sort());
    assert.ok(partial[0].declaration.legacyRefs?.includes(legacyRef));
    const { admission } = partial[0];
    admission.instance.pluginInstanceId = pluginId;
    admission.packageRecord.provenance.dependencyClosure = 'shipped';
    const adapters = [...new Map(partial.map(({ declaration }) => [declaration.id, declaration])).values()];
    const activation = new AbortController();
    t.after(() => activation.abort());
    registrations.set(pluginId, { admission, declaration: { protocolVersion: 2, adapters }, activation });
    const unregister = access.registerSession(admission, registry);
    assert.deepEqual(await access.defaultCatalog(clientId), { pluginId, contributionId: expected });
    admission.instance.activationState = 'disabled';
    assert.equal(await access.defaultCatalog(clientId), undefined);
    unregister();
  }
});
