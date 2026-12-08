import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { createAgentAdapterV2Discovery } from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-v2-discovery.js';
import { createRuntimeModelCatalog } from '../../dist/domains/plugin/declared/agent-adapter/agent-model-catalog.js';
import { discoverNativeRuntimes } from '../../dist/routes/native-runtimes.js';
import { registerRuntimeCatalogRoute } from '../../dist/routes/runtime-catalog-route.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';
import { readKimiCatalogConfig } from '../helpers/kimi-catalog-config-fixture.js';

test('Kimi native catalog reads bounded model and effort metadata without exposing provider settings', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'kimi-catalog-'));
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previous;
  });
  const path = join(home, 'config.toml');
  const config = [
    'default_model = "my-model"',
    'default_thinking = true',
    '[models.my-model]',
    'model = "provider-private-real-model"',
    'support_efforts = ["low", "high"]',
    'default_effort = "high"',
    '[providers.fixture]',
    'api_key = "synthetic-secret-not-returned"',
  ].join('\n');
  await writeFile(path, config);
  const activation = new AbortController();
  const readCatalog = readKimiCatalogConfig(activation.signal);
  assert.deepEqual(await readCatalog(t.signal), {
    config: { default_model: 'my-model', default_thinking: true },
    rows: [{ key: 'my-model', fields: { default_effort: 'high', support_efforts: ['low', 'high'] } }],
  });
  await assert.rejects(readCatalog(t.signal), /catalog_request_not_approved/);

  await writeFile(path, config + '\n' + ' '.repeat(256 * 1024));
  assert.deepEqual(await readKimiCatalogConfig(activation.signal)(t.signal), { config: {}, rows: [] });
  activation.abort(new Error('plugin disabled'));
  await assert.rejects(readKimiCatalogConfig(activation.signal)(t.signal), /plugin disabled/);
});

test('Kimi runtime-models uses the installed catalog declaration and discards a result changed mid-flight', async (t) => {
  const app = Fastify();
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const { manager, runtime, projectRoot, setEnabled } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const adapters = runtime.agentAdaptersV2;
  const previousHome = process.env.KIMI_CODE_HOME;
  const previousRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  const home = join(projectRoot, 'kimi-catalog-home');
  await mkdir(home);
  process.env.KIMI_CODE_HOME = home;
  process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
  const config = join(home, 'config.toml');
  const setModel = (model) =>
    writeFile(config, `default_model = "${model}"\n[models.${model}]\nsupport_efforts = ["low"]\n`);
  await setModel('first');
  assert.deepEqual(await adapters.defaultCatalog('kimi', true), ref);
  const lookups = [];
  const existing = await discoverNativeRuntimes(projectRoot, (command) => {
    lookups.push(command);
    return null;
  });
  assert.equal(
    existing.runtimes.some(({ id }) => id === 'kimi'),
    false,
  );
  assert.equal(lookups.includes('kimi'), false);
  const previousMembers = catRegistry.getAllConfigs();
  const saved = { id: 'fixture-kimi-acp', clientId: 'kimi', carrier: 'acp', configurationSource: 'native_tool' };
  catRegistry.register(saved.id, { ...saved, agentProvider: `plugin:${ref.pluginId}/${ref.contributionId}` });
  catRegistry.register('misbound-kimi-acp', {
    ...saved,
    id: 'misbound-kimi-acp',
    agentProvider: 'plugin:fixture.alternate/kimi',
  });
  t.after(async () => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(previousMembers)) catRegistry.register(id, config);
    if (previousHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previousHome;
    if (previousRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previousRoot;
    await app.close();
  });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let calls = 0;
  let pause = false;
  registerRuntimeCatalogRoute(app, {
    ...createRuntimeModelCatalog({
      catalogGeneration: adapters.catalogGeneration,
      defaultCatalog: adapters.defaultCatalog,
      async catalog(requested, target) {
        assert.deepEqual(requested, ref);
        assert.equal(target.cwd, projectRoot);
        assert.equal(target.command, undefined, 'compatibility requests must never acquire a CLI command');
        calls++;
        const catalog = await adapters.catalog(requested, target);
        if (pause) {
          started.resolve();
          await release.promise;
        }
        assert.equal(catalog?.status, 'configured');
        // Static Kimi results are configured. Exercise the shared live-cache policy with the same Worker data.
        return { ...catalog, status: 'live' };
      },
    }),
    discoverRuntimes: async () => existing,
  });
  const request = (runtimeId = 'kimi') =>
    app.inject({
      method: 'POST',
      url: '/api/cats/runtime-models',
      headers: { 'x-cat-cafe-user': 'fixture' },
      payload: { runtimeId },
    });
  const response = await request();
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().defaultModel, 'first', response.body);
  assert.deepEqual((await request()).json(), response.json());
  assert.equal(calls, 1);
  await writeFile(join(home, 'unrelated.toml'), '# unrelated');
  assert.deepEqual((await request()).json(), response.json());
  assert.equal(calls, 1);
  await setModel('second');
  assert.equal((await request()).json().defaultModel, 'second');
  assert.equal(calls, 2);
  const acp = await request(`acp:${saved.id}`);
  assert.equal(acp.statusCode, 200);
  assert.equal(acp.json().defaultModel, 'second');
  assert.equal((await request('acp:misbound-kimi-acp')).statusCode, 404);
  assert.equal(calls, 3);

  await setModel('pending');
  pause = true;
  const inFlight = request();
  await Promise.race([
    started.promise,
    inFlight.then(() => assert.fail('Worker catalog did not enter the test pause')),
  ]);
  await setModel('after-pause');
  release.resolve();
  const unavailable = { status: 'configured', models: [], message: 'plugin_unavailable' };
  assert.deepEqual((await inFlight).json(), unavailable);
  pause = false;
  assert.equal((await request()).json().defaultModel, 'after-pause');
  assert.equal(calls, 5);

  const runtimeIds = ['kimi', `acp:${saved.id}`];
  const generation = await adapters.catalogGeneration(ref, projectRoot, true);
  await setEnabled(ref.pluginId, false);
  for (const id of runtimeIds) assert.deepEqual((await request(id)).json(), unavailable);
  assert.equal(calls, 5);

  await setEnabled(ref.pluginId, true);
  assert.notEqual(await adapters.catalogGeneration(ref, projectRoot, true), generation);
  for (const id of runtimeIds) assert.equal((await request(id)).json().defaultModel, 'after-pause');
  assert.equal(calls, 7);

  const { plugin } = await manager.get(ref.pluginId);
  await manager.uninstall(ref.pluginId, { expectedRevision: plugin.lifecycleRevision });
  for (const id of runtimeIds) assert.deepEqual((await request(id)).json(), unavailable);
  assert.equal(calls, 7);
  assert.equal(lookups.includes('kimi'), false);
});

test('an active command-backed catalog without config inputs is probed on each completed request', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const instance = { pluginInstanceId: 'legacy-kimi', packageDigest: 'sha512-legacy', lifecycleRevision: 1 };
  const current = { instance, entry: { operations: ['catalog'] }, lifetime: t.signal };
  let calls = 0;
  const discovery = createAgentAdapterV2Discovery({
    active: async () => current,
    discoveryTransport: () => ({}),
    async invoke() {
      const model = `legacy-model-${++calls}`;
      return { status: 'live', models: [{ value: model, label: model }], defaultModel: model };
    },
  });
  registerRuntimeCatalogRoute(app, {
    ...createRuntimeModelCatalog({
      ...discovery,
      async defaultCatalog(clientId) {
        assert.equal(clientId, 'openai');
        return { pluginId: 'legacy.fixture-catalog', contributionId: 'cli' };
      },
    }),
    async discoverRuntimes() {
      return {
        runtimes: [{ id: 'codex', clientId: 'openai', installed: true, command: process.execPath, models: [] }],
      };
    },
  });
  const request = () =>
    app.inject({
      method: 'POST',
      url: '/api/cats/runtime-models',
      headers: { 'x-cat-cafe-user': 'fixture' },
      payload: { runtimeId: 'codex' },
    });
  assert.equal((await request()).json().defaultModel, 'legacy-model-1');
  assert.equal((await request()).json().defaultModel, 'legacy-model-2');
});
