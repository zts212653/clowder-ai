import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  agentAccessDetectionSchema,
  agentAdapterCatalog,
  agentAdapterDetection,
  agentAdapterOptions,
} from '@clowder-ai/agent-contract';
import Fastify from 'fastify';
import { bootstrapCatCatalog } from '../../dist/config/cat-catalog-store.js';
import { sessionImplementationKey } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAdapterNativeToolCapabilityReader } from '../../dist/routes/agent-adapters/adapter-native-tool-capability.js';
import { registerAgentAccessRoutes } from '../../dist/routes/agent-adapters/agent-access-routes.js';
import { registerAgentClientLibraryRoutes } from '../../dist/routes/agent-client-library-routes.js';
import { catsRoutes } from '../../dist/routes/cats.js';
import { selectFakeCodexHome } from '../helpers/fake-codex-home.js';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function detectionFor(spec, overrides = {}) {
  return agentAdapterDetection.parse({
    status: 'ready',
    onboardingEligible: true,
    defaultCarrier: spec.carrier,
    supportedCarriers: spec.carriers,
    supportsNativeTool: Object.fromEntries(spec.carriers.map((carrier) => [carrier, true])),
    configuredModel: spec.defaultModel,
    ...overrides,
  });
}

function catalogFor(spec, overrides = {}) {
  return agentAdapterCatalog.parse({
    status: 'live',
    models: [{ value: spec.defaultModel, label: spec.defaultModel }],
    defaultModel: spec.defaultModel,
    defaultModelLabel: spec.defaultModel,
    defaultModelStatus: 'reported',
    defaultModelSource: 'tool_config',
    ...(spec.defaultServiceTier
      ? { defaultServiceTier: spec.defaultServiceTier, defaultServiceTierLabel: spec.defaultServiceTierLabel }
      : {}),
    ...overrides,
  });
}

const specs = [
  {
    pluginId: 'official.agent-agy',
    contributionId: 'agy',
    clientId: 'google',
    carrier: 'acp',
    carriers: ['cli', 'acp'],
    defaultModel: 'fixture-agy-model',
    operations: ['catalog'],
    defaultServiceTier: 'standard',
    defaultServiceTierLabel: '标准',
  },
  {
    pluginId: 'official.agent-claude-code',
    contributionId: 'claude-code',
    clientId: 'anthropic',
    carrier: 'sdk',
    carriers: ['cli', 'sdk'],
    defaultModel: 'fixture-claude-model',
    operations: ['catalog'],
  },
  {
    pluginId: 'official.agent-codex',
    contributionId: 'codex',
    clientId: 'openai',
    carrier: 'app_server',
    carriers: ['cli', 'app_server'],
    defaultModel: 'fixture-codex-model',
    operations: ['options'],
  },
  {
    pluginId: 'official.agent-dsh',
    contributionId: 'dsh',
    clientId: 'acp',
    carrier: 'acp',
    carriers: ['acp'],
    defaultModel: 'fixture-dsh-model',
    operations: ['catalog'],
  },
  {
    pluginId: 'official.agent-kimi',
    contributionId: 'kimi',
    clientId: 'kimi',
    carrier: 'acp',
    carriers: ['cli', 'acp'],
    defaultModel: 'fixture-kimi-model',
    operations: ['catalog'],
  },
  {
    pluginId: 'official.agent-opencode',
    contributionId: 'opencode',
    clientId: 'opencode',
    carrier: 'acp',
    carriers: ['acp', 'cli'],
    defaultModel: 'fixture-opencode-model',
    operations: ['catalog'],
  },
  {
    pluginId: 'fixture.agent-no-native-tool',
    contributionId: 'no-native-tool',
    clientId: 'kimi',
    carrier: 'cli',
    carriers: ['cli'],
    defaultModel: 'fixture-no-native-model',
    operations: ['catalog'],
    supportsNativeTool: false,
  },
  {
    pluginId: 'fixture.agent-login-required',
    contributionId: 'login-required',
    clientId: 'openai',
    carrier: 'app_server',
    carriers: ['cli', 'app_server'],
    defaultModel: 'fixture-required-model',
    operations: ['catalog'],
    detection: {
      status: 'login-required',
      onboardingEligible: false,
      requiresSetup: true,
    },
  },
];

function adapterRuntime() {
  const all = specs.map((spec) => {
    const ref = { pluginId: spec.pluginId, contributionId: spec.contributionId };
    const instance = {
      pluginId: spec.pluginId,
      pluginInstanceId: `${spec.pluginId}-instance`,
      packageDigest: `${spec.pluginId}-digest`,
      lifecycleRevision: 1,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
      configReadiness: 'ready',
    };
    const binding = {
      ref: sessionImplementationKey(ref),
      pluginInstanceId: instance.pluginInstanceId,
      packageDigest: instance.packageDigest,
      lifecycleRevision: instance.lifecycleRevision,
    };
    const detection = detectionFor(spec, {
      ...(spec.supportsNativeTool === false ? { supportsNativeTool: false, onboardingEligible: true } : {}),
      ...spec.detection,
    });
    const declaration = {
      protocolVersion: 2,
      adapters: [
        {
          id: spec.contributionId,
          clientId: spec.clientId,
          carriers: spec.carriers,
          operations: spec.operations,
        },
      ],
    };
    const catalog = catalogFor(spec);
    const options = agentAdapterOptions.parse({
      models: [{ value: spec.defaultModel, label: spec.defaultModel }],
      configuredModel: spec.defaultModel,
      serviceTiers: ['standard', 'fast'],
      defaultServiceTier: 'fast',
      defaultServiceTierLabel: '极速',
    });
    return { spec, ref, instance, binding, detection, declaration, catalog, options };
  });
  const byRef = new Map(all.map((entry) => [entry.binding.ref, entry]));
  const byInstance = new Map(all.map((entry) => [entry.instance.pluginInstanceId, entry]));
  const inventory = {
    readCurrentAuthority: async (pluginId) => {
      const entry = all.find((candidate) => candidate.spec.pluginId === pluginId);
      if (!entry) return undefined;
      return {
        instance: entry.instance,
        ...(pluginId === 'official.agent-dsh'
          ? {
              packageRecord: {
                packageDigest: entry.instance.packageDigest,
                packageState: 'installed',
                provenance: {
                  kind: 'catalog',
                  catalogId: 'official.agent-dsh',
                  packageName: '@clowder-ai/agent-dsh',
                },
              },
            }
          : {}),
      };
    },
    snapshot: async () => ({
      instances: all.map((entry) => entry.instance),
      packages: all.map((entry) => ({
        packageDigest: entry.instance.packageDigest,
        manifest: { name: entry.spec.pluginId },
      })),
    }),
  };
  const runtime = {
    list: async () => all.map((entry) => entry.binding),
    declaration: (pluginInstanceId) => byInstance.get(pluginInstanceId)?.declaration,
    describe: async (target) => ({ title: byRef.get(sessionImplementationKey(target))?.spec.contributionId }),
    detectWithBinding: async (target) => {
      const entry = byRef.get(sessionImplementationKey(target));
      return entry && { ...entry.detection, binding: entry.binding };
    },
    catalog: async (ref) => byRef.get(sessionImplementationKey(ref))?.catalog,
    options: async (ref) => byRef.get(sessionImplementationKey(ref))?.options,
  };
  return { all, inventory, runtime };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-capability-contract-'));
  const saved = Object.fromEntries(
    [
      'CAT_TEMPLATE_PATH',
      'CAT_CAFE_GLOBAL_CONFIG_ROOT',
      'CAT_CAFE_CONFIG_ROOT',
      'CODEX_HOME',
      'CODEX_SQLITE_HOME',
      'PATH',
    ].map((key) => [key, process.env[key]]),
  );
  const cwd = process.cwd();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    process.chdir(cwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const template = JSON.parse(await readFile(resolve(apiRoot, '../../cat-template.json'), 'utf8'));
  await mkdir(join(root, '.cat-cafe'));
  await writeFile(join(root, 'cat-template.json'), JSON.stringify(template));
  await writeFile(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify({ ...template, breeds: [] }));
  process.env.CAT_TEMPLATE_PATH = join(root, 'cat-template.json');
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  process.chdir(root);
  selectFakeCodexHome(root);
  bootstrapCatCatalog(root, join(root, 'cat-template.json'));

  const { all, inventory, runtime } = adapterRuntime();
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session-user'];
  });
  registerAgentAccessRoutes(app, {
    inventory,
    agentAdaptersV2: runtime,
    readCustomAcp: () => [],
    findDshDesktop: async () => ({
      command: process.execPath,
      startupArgs: ['fixture-dsh-acp.mjs'],
      state: { status: 'ready' },
    }),
  });
  registerAgentClientLibraryRoutes(app, {
    inventory,
    packages: {},
    configuration: { readConfig: async () => undefined },
    registry: { has: () => true },
    agentAdaptersV2: runtime,
    projectRoot: () => root,
  });
  await app.register(catsRoutes, {
    isAgentProviderRegistered: () => true,
    readAgentAdapterCapability: createAdapterNativeToolCapabilityReader(runtime),
  });
  const headers = {
    host: 'localhost',
    'x-cat-cafe-user': owner,
    'x-test-session-user': owner,
    'x-cat-cafe-onboarding-journey': randomUUID(),
  };
  return {
    app,
    all,
    root,
    headers,
    template,
    detect: () =>
      app.inject({
        method: 'POST',
        url: '/api/agent-access/v1/detect',
        headers,
        remoteAddress: '127.0.0.1',
        payload: { refresh: true },
      }),
    models: (ref) =>
      app.inject({
        method: 'POST',
        url: '/api/agent-providers/models',
        headers,
        remoteAddress: '127.0.0.1',
        payload: { ref, refresh: true },
      }),
  };
}

test('Phase B neutral discovery/catalog fields parse under the strict Host contract', () => {
  const detection = agentAdapterDetection.parse({
    status: 'ready',
    onboardingEligible: true,
    defaultCarrier: 'acp',
    supportedCarriers: ['acp', 'cli'],
    supportsNativeTool: { acp: true, cli: true },
    defaultServiceTier: 'fast',
    defaultServiceTierLabel: '极速',
  });
  assert.deepEqual(detection.supportsNativeTool, { acp: true, cli: true });
  assert.equal(agentAdapterDetection.parse({ ...detection, supportsNativeTool: false }).supportsNativeTool, false);
  assert.equal(agentAdapterDetection.safeParse({ ...detection, supportsNativeTool: { acp: 'yes' } }).success, false);
  assert.equal(
    agentAdapterDetection.safeParse({ ...detection, supportedCarriers: ['acp', 'acp', 'cli', 'sdk', 'app_server'] })
      .success,
    false,
  );
  const options = agentAdapterOptions.parse({
    models: [{ value: 'fixture-model', label: 'Fixture' }],
    defaultServiceTier: 'standard',
    defaultServiceTierLabel: '标准',
  });
  assert.equal(options.defaultServiceTier, 'standard');
  const catalog = agentAdapterCatalog.parse({
    status: 'live',
    models: [{ value: 'fixture-model', label: 'Fixture' }],
    defaultModel: 'fixture-model',
    defaultServiceTier: 'fast',
    defaultServiceTierLabel: '极速',
  });
  assert.equal(catalog.defaultServiceTier, 'fast');
  const projected = agentAccessDetectionSchema.parse({
    candidates: [
      {
        id: 'plugin:fixture/adapter',
        label: 'Fixture',
        clientId: 'google',
        installed: true,
        models: [],
        onboardingEligible: true,
        defaultCarrier: 'acp',
        supportedCarriers: ['acp', 'cli'],
        supportsNativeTool: { acp: true },
        defaultServiceTier: 'standard',
        defaultServiceTierLabel: '标准',
      },
    ],
  });
  assert.equal(projected.candidates[0].defaultCarrier, 'acp');
});

test('invariant 1: a ready detected carrier creates a native_tool member without an accountRef', async (t) => {
  const f = await fixture(t);
  const detected = await f.detect();
  assert.equal(detected.statusCode, 200, detected.body);
  const candidates = detected.json().candidates;
  assert.equal(candidates.length, f.all.length);
  for (const { spec } of f.all) {
    if (spec.pluginId === 'official.agent-dsh') continue;
    const candidate = candidates.find(({ id }) => id.endsWith(`/${spec.contributionId}`));
    assert.ok(candidate, spec.pluginId);
    assert.equal(candidate.defaultCarrier, spec.carrier);
    assert.deepEqual(candidate.supportedCarriers, spec.carriers);
    if (spec.supportsNativeTool === false) assert.equal(candidate.supportsNativeTool, false);
    else assert.equal(candidate.supportsNativeTool[spec.carrier], true);
  }
  const dsh = candidates.find(({ id }) => id === 'plugin:official.agent-dsh/dsh');
  assert.ok(dsh);
  assert.equal(dsh.defaultCarrier, 'acp');
  assert.equal(dsh.supportsNativeTool.acp, true);

  const create = (body) =>
    f.app.inject({
      method: 'POST',
      url: '/api/cats',
      headers: {
        ...f.headers,
        'idempotency-key': `onboarding:${f.headers['x-cat-cafe-onboarding-journey']}:cat:${body.catId}`,
      },
      remoteAddress: '127.0.0.1',
      payload: body,
    });
  const createTargets = [
    ...f.all
      .filter(
        (entry) =>
          entry.spec.pluginId !== 'fixture.agent-no-native-tool' &&
          entry.spec.pluginId !== 'fixture.agent-login-required',
      )
      .map((entry) => ({ spec: entry.spec, carrier: entry.spec.carrier })),
    // A declared alternate carrier is equally creatable from the same detection.
    { spec: specs.find(({ pluginId }) => pluginId === 'official.agent-kimi'), carrier: 'cli' },
    { spec: specs.find(({ pluginId }) => pluginId === 'official.agent-agy'), carrier: 'cli' },
  ];
  for (const [index, { spec, carrier }] of createTargets.entries()) {
    const catId = `invariant-${index}-${spec.contributionId}-${carrier.replaceAll('_', '-')}`;
    const body = {
      catId,
      name: `Invariant ${index}`,
      displayName: `Invariant ${index}`,
      color: { primary: '#101010', secondary: '#202020' },
      mentionPatterns: [`@${catId}`],
      roleDescription: 'Invariant fixture',
      personality: 'Invariant fixture',
      clientId: spec.clientId,
      carrier,
      configurationSource: 'native_tool',
      agentProvider: `plugin:${spec.pluginId}/${spec.contributionId}`,
      defaultModel: spec.defaultModel,
      mcpSupport: true,
      ...(spec.clientId === 'acp' || carrier === 'acp'
        ? {
            acp: {
              command: process.execPath,
              startupArgs: ['fixture-acp.mjs'],
              agentProvider: `plugin:${spec.pluginId}/${spec.contributionId}`,
              transport: 'stdio',
            },
          }
        : {}),
    };
    const response = await create(body);
    assert.ok(
      response.statusCode === 200 || response.statusCode === 201,
      `${spec.pluginId}/${carrier}: ${response.body}`,
    );
  }

  const forbidden = await create({
    catId: 'invariant-forbidden-a2a',
    name: 'Forbidden A2A',
    displayName: 'Forbidden A2A',
    color: { primary: '#101010', secondary: '#202020' },
    mentionPatterns: ['@invariant-forbidden-a2a'],
    roleDescription: 'Invariant fixture',
    clientId: 'kimi',
    carrier: 'cli',
    configurationSource: 'native_tool',
    agentProvider: 'plugin:fixture.agent-no-native-tool/no-native-tool',
    defaultModel: 'fixture-no-native-model',
  });
  assert.equal(forbidden.statusCode, 400, forbidden.body);
  assert.match(forbidden.json().error, /暂不支持本机工具模式/);

  const notReady = await create({
    catId: 'invariant-forbidden-login',
    name: 'Forbidden Login',
    displayName: 'Forbidden Login',
    color: { primary: '#101010', secondary: '#202020' },
    mentionPatterns: ['@invariant-forbidden-login'],
    roleDescription: 'Invariant fixture',
    clientId: 'openai',
    carrier: 'app_server',
    configurationSource: 'native_tool',
    agentProvider: 'plugin:fixture.agent-login-required/login-required',
    defaultModel: 'fixture-required-model',
  });
  assert.equal(notReady.statusCode, 400, notReady.body);
  assert.match(notReady.json().error, /暂不支持本机工具模式/);
});

test('invariant 2: options and catalog-only ready adapters both expose non-empty canonical defaults', async (t) => {
  const f = await fixture(t);
  const catalogOnly = await f.models('plugin:official.agent-agy/agy');
  assert.equal(catalogOnly.statusCode, 200, catalogOnly.body);
  const catalogBody = catalogOnly.json();
  assert.deepEqual(catalogBody.defaultModel, 'fixture-agy-model');
  assert.equal(catalogBody.defaultServiceTier, 'standard');
  assert.ok(catalogBody.models.length > 0);

  const optionsOnly = await f.models('plugin:official.agent-codex/codex');
  assert.equal(optionsOnly.statusCode, 200, optionsOnly.body);
  const optionsBody = optionsOnly.json();
  assert.equal(optionsBody.status, 'live');
  assert.ok(optionsBody.models.length > 0);
  assert.equal(optionsBody.defaultModel, 'fixture-codex-model');
  assert.equal(optionsBody.defaultServiceTier, 'fast');
  assert.equal(optionsBody.defaultServiceTierLabel, '极速');
});

test('cat templates keep neutral preferredProviders/defaultSelected metadata intact', async (t) => {
  const f = await fixture(t);
  const response = await f.app.inject({ method: 'GET', url: '/api/cat-templates', headers: f.headers });
  assert.equal(response.statusCode, 200, response.body);
  const templates = response.json().templates;
  assert.ok(templates.length > 0);
  const expected = f.template.roleTemplates.filter(
    ({ preferredProviders, defaultSelected }) => preferredProviders !== undefined || defaultSelected !== undefined,
  );
  assert.ok(expected.length > 0);
  for (const source of expected) {
    const returned = templates.find(({ id }) => id === source.id);
    assert.ok(returned, source.id);
    assert.deepEqual(returned.preferredProviders, source.preferredProviders);
    assert.equal(returned.defaultSelected, source.defaultSelected);
  }
});
