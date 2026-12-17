import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntimeModelCatalog } from '../dist/domains/plugin/declared/agent-adapter/agent-model-catalog.js';
import { createCatalogCache } from '../dist/routes/runtime-catalog-route.js';

const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-sdk' };
const target = {
  kind: 'claude',
  catalogClient: 'anthropic',
  command: 'owned-offline-cli',
  args: [],
  cwd: '/fixture-project',
  model: 'selected-model',
};
test('Claude catalog retains independent plugin settings when native model discovery returns no models', async () => {
  let activation = 'candidate-1';
  const claude = {
    async defaultCatalog(clientId) {
      assert.equal(clientId, 'anthropic');
      return ref;
    },
    async catalogGeneration(plugin) {
      assert.deepEqual(plugin, ref);
      return activation;
    },
    async catalog(plugin, scope) {
      assert.deepEqual(plugin, ref);
      assert.deepEqual(scope, {
        cwd: target.cwd,
        command: target.command,
        model: target.model,
        generation: activation,
      });
      return {
        status: 'unavailable',
        models: [],
        defaultModel: 'offline-model',
        defaultEffort: 'high',
        defaultModelSource: 'tool_config',
        selectedModel: target.model,
        selectedEffort: 'medium',
      };
    },
  };
  const { modelCatalogGeneration: generation, discoverModelCatalog: discover } = createRuntimeModelCatalog(claude);
  const cache = createCatalogCache(discover);
  const first = await generation({ clientId: 'anthropic' });
  const result = await cache(first, { ...target, generation: first });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.defaultModel, 'offline-model');
  assert.equal(result.defaultEffort, 'high');
  assert.equal(result.selectedEffort, 'medium');
  assert.equal(result.defaultModelSource, 'tool_config');
  activation = undefined;
  assert.equal(await generation({ clientId: 'anthropic' }), undefined);
  assert.equal(await discover(target), undefined);
  activation = 'candidate-2';
  assert.notEqual(await generation({ clientId: 'anthropic' }), first);
  assert.equal(await discover({ ...target, generation: first }), undefined);
});
