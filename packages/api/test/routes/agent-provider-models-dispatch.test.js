import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { registerAgentClientLibraryRoutes } from '../../dist/routes/agent-client-library-routes.js';
import { invalidateCliCommand } from '../../dist/utils/cli-resolve.js';
import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';

const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
const headers = { host: 'localhost', 'x-test-session-user': owner };

async function routeFixture(t, { ref, admission, runtime }) {
  const root = await mkdtemp(join(tmpdir(), 'agent-provider-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = { ...admission.instance, configReadiness: 'ready' };
  const inventory = {
    readCurrentAuthority: async () => ({ ...admission, instance }),
    snapshot: async () => ({
      instances: [instance],
      packages: [
        {
          ...admission.packageRecord,
          manifest: admission.packageRecord.manifest ?? { name: instance.pluginId },
        },
      ],
    }),
  };
  const registry =
    typeof runtime?.agentAdapterV2 === 'function' ? new SessionImplementationRegistry() : { has: () => true };
  const access =
    typeof runtime?.agentAdapterV2 === 'function' ? createAgentAdapterV2Access(inventory, runtime) : undefined;
  const release = access?.registerSession({ ...admission, instance }, registry);
  if (access) assert.ok(release, 'the declared transport must register discovery');
  t.after(() => release?.());

  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session-user'];
  });
  registerAgentClientLibraryRoutes(app, {
    inventory,
    packages: {},
    configuration: { readConfig: async () => undefined },
    registry,
    agentAdaptersV2: access ?? runtime,
    projectRoot: () => root,
  });
  const models = (params = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/agent-providers/models',
      headers,
      remoteAddress: '127.0.0.1',
      payload: { ref, ...params },
    });
  return { instance, inventory, registry, app, models, root };
}

function invocationRuntime(admission, entry, invoke) {
  const activation = new AbortController();
  return {
    activation,
    runtime: {
      agentAdapterV2: () => ({ protocolVersion: 2, adapters: [entry] }),
      operationActivationSignal: () => activation.signal,
      invoke,
    },
  };
}

test('a self-contained catalog declaration answers model discovery without a caller command', async (t) => {
  const ref = { pluginId: 'official.agent-dsh', contributionId: 'dsh' };
  const { admission, declaration: entry } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  admission.packageRecord.provenance.dependencyClosure = 'shipped';
  const calls = [];
  const { activation, runtime } = invocationRuntime(admission, entry, async (_id, action, _params, options) => {
    calls.push({ action, nativeRuntime: options.nativeRuntime });
    assert.equal(action, 'dsh.catalog');
    return {
      status: 'configured',
      models: [
        { value: 'dsh-model-a', label: 'A' },
        { value: 'dsh-model-b', label: 'B' },
      ],
      defaultModel: 'dsh-model-a',
    };
  });
  t.after(() => activation.abort());
  const f = await routeFixture(t, {
    ref: `plugin:${ref.pluginId}/${ref.contributionId}`,
    admission,
    runtime,
  });

  const response = await f.models();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().status, 'configured');
  assert.deepEqual(
    response.json().models.map(({ value }) => value),
    ['dsh-model-a', 'dsh-model-b'],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].nativeRuntime, undefined, 'a self-contained catalog executes its declared module');
});

test('a bound catalog uses just the saved member home and launch arguments, never caller-supplied paths', async (t) => {
  const ref = 'plugin:official.agent-dsh/dsh';
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-dsh', 'dsh');
  admission.packageRecord.provenance.dependencyClosure = 'shipped';
  const calls = [];
  const { activation, runtime } = invocationRuntime(admission, declaration, async (_id, _action, params) => {
    calls.push(params);
    return { status: 'configured', models: [] };
  });
  t.after(() => activation.abort());
  const f = await routeFixture(t, { ref, admission, runtime });
  const prior = catRegistry.getAllIds().map((id) => [id, catRegistry.getOrThrow(id)]);
  t.after(() => {
    catRegistry.reset();
    for (const [id, entry] of prior) catRegistry.register(id, entry.config, entry);
  });
  const catId = 'catalog-member';
  const args = ['--profile', 'acp', '--patch', join(f.root, 'member.patch.yml')];
  const acp = { command: 'dsh', startupArgs: args, agentProvider: ref };
  const configurationTemplatePath = join(f.root, 'cat-template.json');
  await writeFile(
    configurationTemplatePath,
    JSON.stringify({ version: 2, breeds: [{ catId, variants: [{ catId, acp }] }] }),
  );
  catRegistry.register(
    catId,
    { id: catId, clientId: 'acp', carrier: 'acp', agentProvider: ref, env: { DSH_HOME: f.root, OTHER: 'private' } },
    { configurationTemplatePath },
  );
  const response = await f.models({ catId });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(calls[0], { registeredAcp: { home: f.root, args } });
  assert.equal((await f.models({ catId, registeredAcp: { home: f.root, args } })).statusCode, 400);
  assert.equal(calls.length, 1);
  assert.equal((await f.models({ catId: 'unsaved-draft' })).statusCode, 200);
  assert.deepEqual(calls[1], {});
});

test('a catalogProbe declaration resolves its launchPlan CLI on Windows .cmd shims', async (t) => {
  const ref = { pluginId: 'official.agent-opencode', contributionId: 'opencode' };
  const { admission, declaration: entry } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
  admission.packageRecord.provenance.dependencyClosure = 'shipped';
  const parent = await mkdtemp(join(tmpdir(), 'agent-provider-probe-'));
  const bin = join(parent, 'bin');
  await mkdir(bin);
  const marker = join(parent, 'calls.log');
  const script = join(parent, 'opencode.js');
  const savedPath = process.env.PATH;
  await writeFile(
    script,
    [
      'const { appendFileSync } = process.getBuiltinModule("node:fs");',
      `appendFileSync(${JSON.stringify(marker)}, "called\\n");`,
      'process.stdout.write("provider/model-a\\nprovider/model-b\\n");',
    ].join('\n'),
  );
  await writeFile(
    join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode'),
    process.platform === 'win32'
      ? `@node "%~dp0\\..\\opencode.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = bin + delimiter + savedPath;
  invalidateCliCommand('opencode');
  t.after(async () => {
    process.env.PATH = savedPath;
    invalidateCliCommand('opencode');
    await rm(parent, { recursive: true, force: true });
  });

  const calls = [];
  const { activation, runtime } = invocationRuntime(admission, entry, async (_id, action, _params, options) => {
    calls.push({ action, nativeRuntime: options.nativeRuntime });
    assert.equal(action, 'opencode.catalog');
    const catalog = await options.nativeRuntime.readCatalog(AbortSignal.timeout(20_000));
    return {
      status: 'live',
      models: catalog.models.map(({ id }) => ({ value: id, label: id })),
      defaultModel: catalog.models[0]?.id,
    };
  });
  t.after(() => activation.abort());
  const f = await routeFixture(t, {
    ref: `plugin:${ref.pluginId}/${ref.contributionId}`,
    admission,
    runtime,
  });

  const response = await f.models();
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    response.json().models.map(({ value }) => value),
    ['provider/model-a', 'provider/model-b'],
  );
  assert.equal(calls.length, 1);
  assert.ok(calls[0].nativeRuntime?.readCatalog, 'the declared probe is exposed as readCatalog');
  assert.equal(await readFile(marker, 'utf8'), 'called\n', 'the declared CLI from launchPlan actually ran');
});

test('options with one configured model upgrades to catalog and preserves options metadata', async (t) => {
  let catalogOutcome = 'full';
  let catalogCalls = 0;
  const options = {
    models: [{ value: 'configured-model', label: 'Configured' }],
    configuredModel: 'configured-model',
    configuredEffort: 'xhigh',
    defaultServiceTier: 'fast',
    defaultServiceTierLabel: '极速',
    serviceTiers: ['standard', 'fast'],
    effortOptions: [{ value: 'high', label: 'High' }],
  };
  const runtime = {
    declaration: () => ({
      protocolVersion: 2,
      adapters: [{ id: 'dual', operations: ['options', 'catalog'] }],
    }),
    options: async () => options,
    catalog: async () => {
      catalogCalls += 1;
      if (catalogOutcome === 'throw') throw new Error('catalog probe failed');
      if (catalogOutcome === 'unavailable') return { status: 'unavailable', models: [] };
      if (catalogOutcome === 'large-options') return options;
      return {
        status: 'live',
        ...(catalogOutcome === 'own-effort' && { defaultEffort: 'high', defaultEffortLabel: 'High' }),
        models: [
          { value: 'model-a', label: 'A' },
          { value: 'model-b', label: 'B' },
          { value: 'model-c', label: 'C' },
        ],
      };
    },
  };
  const instance = {
    pluginId: 'fixture.agent-dual',
    pluginInstanceId: 'fixture-dual-instance',
    packageDigest: 'fixture-dual-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    configReadiness: 'ready',
  };
  const f = await routeFixture(t, {
    ref: 'plugin:fixture.agent-dual/dual',
    admission: {
      instance,
      packageRecord: {
        pluginId: instance.pluginId,
        packageDigest: instance.packageDigest,
        packageState: 'installed',
        manifest: { name: 'fixture' },
        provenance: { kind: 'local-archive' },
      },
    },
    runtime,
  });

  const upgraded = await f.models();
  assert.equal(upgraded.statusCode, 200, upgraded.body);
  assert.equal(upgraded.json().models.length, 3);
  assert.equal(upgraded.json().defaultServiceTier, 'fast');
  assert.equal(upgraded.json().defaultServiceTierLabel, '极速');
  assert.deepEqual(upgraded.json().serviceTiers, ['standard', 'fast']);
  assert.deepEqual(upgraded.json().effortOptions, [{ value: 'high', label: 'High' }]);
  assert.equal(upgraded.json().defaultModel, 'configured-model');
  assert.equal(upgraded.json().defaultEffort, 'xhigh');
  assert.equal(upgraded.json().defaultEffortLabel, 'xhigh');
  assert.equal(upgraded.json().defaultEffortSource, 'tool_config');
  assert.equal(catalogCalls, 1);
  catalogOutcome = 'own-effort';
  const reported = (await f.models()).json();
  assert.equal(reported.defaultEffort, 'high');
  assert.equal(reported.defaultEffortLabel, 'High');
  assert.equal(reported.defaultEffortSource, undefined);

  catalogOutcome = 'throw';
  const thrown = await f.models();
  assert.equal(thrown.statusCode, 200, thrown.body);
  assert.deepEqual(thrown.json().models, [{ value: 'configured-model', label: 'Configured' }]);
  assert.equal(thrown.json().status, 'live');
  assert.equal(thrown.json().defaultServiceTier, 'fast');
  assert.equal((await f.models({ model: 'configured-model' })).json().defaultEffort, 'xhigh');
  assert.equal((await f.models({ model: 'other-model' })).json().defaultEffort, undefined);
  assert.equal((await f.models({ accountRef: 'managed' })).json().defaultEffort, undefined);

  catalogOutcome = 'unavailable';
  const unavailable = await f.models();
  assert.equal(unavailable.statusCode, 200, unavailable.body);
  assert.equal(unavailable.json().models.length, 1);
  assert.equal(unavailable.json().defaultServiceTierLabel, '极速');

  catalogOutcome = 'large-options';
  options.models = [
    { value: 'model-a', label: 'A' },
    { value: 'model-b', label: 'B' },
  ];
  const before = catalogCalls;
  const existing = await f.models();
  assert.equal(existing.statusCode, 200, existing.body);
  assert.equal(catalogCalls, before, 'a multi-model options result does not start a catalog probe');
});
