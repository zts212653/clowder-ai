import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { registerRuntimeCatalogRoute } from '../dist/routes/runtime-catalog-route.js';
import { catalogRpc } from '../dist/routes/runtime-catalog-rpc.js';
import { parseAcpCatalog } from '../dist/routes/runtime-model-catalog.js';

test('ACP discovery can finish a 28-second handshake without sending a model prompt', async (t) => {
  const script = `
    const methods = [];
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const msg = JSON.parse(line);
      methods.push(msg.method);
      if (msg.method === 'hang') return;
      console.log(JSON.stringify({id:msg.id,result:{methods}}));
    });`;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rpc = catalogRpc(process.execPath, ['-e', script], process.cwd());
  try {
    await rpc.request('initialize', {});
    t.mock.timers.tick(28_000);
    assert.deepEqual(await rpc.request('session/new', { mcpServers: [] }), {
      methods: ['initialize', 'session/new'],
    });
    const unavailable = assert.rejects(rpc.request('hang', {}), { message: 'catalog_unavailable' });
    t.mock.timers.tick(17_001);
    await unavailable;
  } finally {
    t.mock.timers.reset();
    await rpc.close();
  }
});

test('closing discovery rejects a pending late response and reaps the owned process', async () => {
  const script = `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') console.log(JSON.stringify({id:msg.id,result:{pid:process.pid}}));
      else setTimeout(() => console.log(JSON.stringify({id:msg.id,result:{late:true}})), 1000);
    });`;
  const rpc = catalogRpc(process.execPath, ['-e', script], process.cwd());
  try {
    const initialized = await rpc.request('initialize', {});
    const pending = assert.rejects(rpc.request('session/new', { mcpServers: [] }), {
      message: 'catalog_unavailable',
    });
    const closing = rpc.close();
    assert.equal(rpc.close(), closing, 'cleanup must remain idempotent while a response is pending');
    await closing;
    await pending;
    assert.throws(() => process.kill(initialized.pid, 0), 'the owned discovery process must exit');
    await assert.rejects(rpc.request('session/new', {}), { message: 'catalog_unavailable' });
  } finally {
    await rpc.close();
  }
});

test('the reported default identifies its provider even when two providers use the same model name', () => {
  const session = {
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: '["custom","shared-model"]',
        options: [
          {
            group: 'official',
            name: 'Official',
            options: [{ value: '["official","shared-model"]', name: 'Shared Model' }],
          },
          {
            group: 'custom',
            name: 'Custom Gateway',
            options: [{ value: '["custom","shared-model"]', name: 'Shared Model' }],
          },
        ],
      },
    ],
  };
  const result = parseAcpCatalog(session, session);
  assert.equal(result.defaultModel, '["custom","shared-model"]');
  assert.equal(result.defaultModelStatus, 'reported');
  assert.equal(result.defaultModelLabel, 'Custom Gateway / Shared Model');
});

test('a saved official DSH member never re-enters the legacy catalog or adopts its default', async (t) => {
  const catId = 'catalog-fixture-bound-dsh';
  const runtimeId = 'acp:' + catId;
  const config = {
    id: catId,
    carrier: 'acp',
    agentProvider: 'plugin:official.agent-dsh/dsh',
    defaultModel: ' ["kit","selected-model"] ',
  };
  const registeredBefore = catRegistry.getAllIds().map((id) => [id, catRegistry.getOrThrow(id)]);
  catRegistry.register(catId, config);
  const malformed = [
    ['catalog-fixture-malformed-tuple', '["broken",42]'],
    ['catalog-fixture-opaque-object', '{"model":"opaque"}'],
    ['catalog-fixture-nested-route', '["provider","{}"]'],
    ['catalog-fixture-invalid-json', '["provider"'],
  ];
  for (const [id, defaultModel] of malformed) catRegistry.register(id, { ...config, id, defaultModel });
  const nestedId = 'catalog-fixture-nested-binding';
  const clearedId = 'catalog-fixture-cleared-binding';
  const configurationTemplatePath = join(mkdtempSync(join(tmpdir(), 'dsh-model-fallback-')), 'cat-template.json');
  const acp = { command: 'dsh', startupArgs: ['--profile', 'acp'], agentProvider: config.agentProvider };
  writeFileSync(
    configurationTemplatePath,
    JSON.stringify({
      breeds: [
        {
          variants: [
            { catId: nestedId, acp },
            { catId: clearedId, acp },
          ],
        },
      ],
    }),
  );
  const plainModel = ' saved-native-model ';
  catRegistry.register(
    nestedId,
    { ...config, id: nestedId, agentProvider: undefined, defaultModel: plainModel },
    { configurationTemplatePath },
  );
  catRegistry.register(clearedId, { ...config, id: clearedId, agentProvider: null }, { configurationTemplatePath });
  t.after(() => {
    catRegistry.reset();
    for (const [id, entry] of registeredBefore) catRegistry.register(id, entry.config, entry);
  });

  let discoveries = 0;
  const app = Fastify();
  t.after(() => app.close());
  registerRuntimeCatalogRoute(app, {
    async discoverRuntimes() {
      discoveries++;
      return { runtimes: [{ id: 'dsh', installed: true, dshDesktop: true, models: ['wrong-default'] }] };
    },
  });
  const request = (payload) =>
    app.inject({ method: 'POST', url: '/api/cats/runtime-models', headers: { 'x-cat-cafe-user': 'fixture' }, payload });
  for (const payload of [
    { runtimeId },
    { runtimeId: 'dsh', catId, model: 'draft-model', refresh: true },
    { runtimeId: 'dsh:1234567890abcdef', catId },
  ]) {
    const response = await request(payload);
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(response.json(), {
      status: 'configured',
      models: [{ value: config.defaultModel, label: 'kit / selected-model' }],
      selectedModel: config.defaultModel,
      selectedModelLabel: 'kit / selected-model',
      message: 'plugin_catalog_required',
    });
  }
  for (const [id] of malformed)
    assert.deepEqual((await request({ runtimeId: 'acp:' + id })).json(), {
      status: 'configured',
      models: [],
      message: 'plugin_catalog_required',
    });
  assert.deepEqual((await request({ runtimeId: 'acp:' + nestedId })).json(), {
    status: 'configured',
    models: [{ value: plainModel, label: 'saved-native-model' }],
    selectedModel: plainModel,
    selectedModelLabel: 'saved-native-model',
    message: 'plugin_catalog_required',
  });
  assert.equal(discoveries, 0);
  const cleared = await request({ runtimeId: 'dsh', catId: clearedId });
  assert.equal(cleared.json().message, 'configured_only');
  assert.equal(discoveries, 1);
  const legacy = await request({ runtimeId: 'dsh' });
  assert.deepEqual(legacy.json().models, [{ value: 'wrong-default', label: 'wrong-default' }]);
  assert.equal(discoveries, 2);
});
