import assert from 'node:assert/strict';
import { mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { createRuntimeModelCatalog } from '../../dist/domains/plugin/declared/agent-adapter/agent-model-catalog.js';
import * as kimiNative from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { discoverAdditionalRuntimes } from '../../dist/routes/native-additional-runtimes.js';
import { registerRuntimeCatalogRoute } from '../../dist/routes/runtime-catalog-route.js';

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
  const { readCatalog } = kimiNative.grantKimiCatalog(activation.signal);
  assert.deepEqual(await readCatalog(t.signal), {
    defaultModel: 'my-model',
    thinkingEnabled: true,
    models: [{ alias: 'my-model', defaultEffort: 'high', efforts: ['low', 'high'] }],
  });
  await assert.rejects(readCatalog(t.signal), /catalog_request_not_approved/);

  await writeFile(path, config + '\n' + ' '.repeat(256 * 1024));
  assert.deepEqual(await kimiNative.grantKimiCatalog(activation.signal).readCatalog(t.signal), { models: [] });
  activation.abort(new Error('plugin disabled'));
  await assert.rejects(kimiNative.grantKimiCatalog(activation.signal).readCatalog(t.signal), /plugin disabled/);
});

test('Kimi runtime-models dispatches through the active plugin generation', async (t) => {
  const app = Fastify();
  const previousHome = process.env.KIMI_CODE_HOME;
  const home = await mkdtemp(join(tmpdir(), 'kimi-catalog-mtime-'));
  process.env.KIMI_CODE_HOME = home;
  const config = join(home, 'config.toml');
  await writeFile(config, '# catalog version 1\n');
  await utimes(config, 1700000000, 1700000000);
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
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
    await app.close();
  });
  const catalog = {
    status: 'live',
    models: [{ value: 'kimi-model', label: 'Kimi model', efforts: [] }],
    defaultModel: 'kimi-model',
    selectedModel: 'kimi-model',
    thinkingEnabled: false,
    effortOptions: [],
  };
  let generation = 'kimi-signed-package';
  let calls = 0;
  registerRuntimeCatalogRoute(app, {
    ...createRuntimeModelCatalog({
      async catalogGeneration(requested) {
        assert.deepEqual(requested, ref);
        return generation;
      },
      async catalog(requested, target) {
        assert.deepEqual(requested, ref);
        assert.equal(target.model, 'kimi-model');
        assert.equal(target.generation, generation);
        calls++;
        return catalog;
      },
    }),
    async discoverRuntimes() {
      return { runtimes: discoverAdditionalRuntimes(() => 'kimi-fixture') };
    },
  });
  const request = (runtimeId = 'kimi') =>
    app.inject({
      method: 'POST',
      url: '/api/cats/runtime-models',
      headers: { 'x-cat-cafe-user': 'fixture' },
      payload: { runtimeId, model: 'kimi-model' },
    });
  const response = await request();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), catalog);
  assert.deepEqual((await request()).json(), catalog);
  assert.equal(calls, 1);
  await writeFile(config, '# catalog version 2\n');
  await utimes(config, 1700000001, 1700000001);
  assert.deepEqual((await request()).json(), catalog);
  assert.equal(calls, 2);
  const acp = await request(`acp:${saved.id}`);
  assert.equal(acp.statusCode, 200);
  assert.deepEqual(acp.json(), catalog);
  assert.equal((await request('acp:misbound-kimi-acp')).statusCode, 404);
  assert.equal(calls, 3);
  generation = undefined;
  assert.deepEqual((await request()).json(), { status: 'configured', models: [], message: 'plugin_unavailable' });
  assert.deepEqual((await request(`acp:${saved.id}`)).json(), {
    status: 'configured',
    models: [],
    message: 'plugin_unavailable',
  });
  assert.equal(calls, 3);
});
