import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntimeModelCatalog } from '../dist/domains/plugin/declared/agent-adapter/agent-model-catalog.js';

const defaultModel = '["local","default"]';
const otherModel = '["remote", "preferred"]';
const client = `
  const { appendFileSync } = require('node:fs');
  const { createInterface } = require('node:readline');
  const native = JSON.parse(process.argv[2]);
  const selected = JSON.parse(process.argv[3]);
  const describe = (model, effort) => [
    {
      type: 'select', category: 'model', id: 'model-option', currentValue: model,
      options: [{ name: 'Providers', options: [{ value: native, name: 'Default' }, { value: selected, name: 'Preferred' }] }],
    },
    { type: 'select', category: 'thought_level', id: 'effort-option', currentValue: effort, options: [{ value: effort, name: effort }] },
  ];
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    appendFileSync(process.argv[1], JSON.stringify({ method, params }) + '\\n');
    if (method === 'initialize' && params.protocolVersion === 1) {
      console.log(JSON.stringify({ id, result: { protocolVersion: 1 } }));
    } else if (method === 'session/new' && params.cwd === process.cwd() && params.mcpServers.length === 0) {
      console.log(JSON.stringify({ id, result: { sessionId: 'synthetic', configOptions: describe(native, 'low') } }));
    } else if (method === 'session/set_config_option' && params.value === selected) {
      console.log(JSON.stringify({ id, result: { configOptions: describe(selected, 'high') } }));
    } else {
      console.log(JSON.stringify({ id, error: { code: -32601, message: 'Unexpected catalog request' } }));
    }
  });
`;

test('the Host reads a configured ACP catalog without Agent Access and only selects an advertised exact model', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'host-acp-catalog-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { discoverModelCatalog: discover, modelCatalogGeneration } = createRuntimeModelCatalog({
    catalogGeneration: async () => assert.fail('ACP read must use the Host catalog generation'),
    catalog: async () => assert.fail('ACP read must not call an adapter'),
  });
  const generation = await modelCatalogGeneration('acp');

  for (const [index, model, selectionSent] of [
    [0, otherModel, true],
    [1, defaultModel, false],
    [2, 'Preferred', false],
  ]) {
    const log = join(cwd, `requests-${index}.jsonl`);
    const result = await discover({
      kind: 'acp',
      command: process.execPath,
      args: ['-e', client, log, JSON.stringify(defaultModel), JSON.stringify(otherModel)],
      cwd,
      model,
      generation,
    });
    assert.equal(result?.status, 'live');
    assert.equal(result.defaultModel, defaultModel);
    assert.equal(result.defaultEffort, 'low');
    assert.deepEqual(
      result.models.map(({ value }) => value),
      [defaultModel, otherModel],
    );

    const requests = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(
      requests.map(({ method }) => method),
      selectionSent ? ['initialize', 'session/new', 'session/set_config_option'] : ['initialize', 'session/new'],
    );
    if (selectionSent) {
      assert.deepEqual(requests[2].params, { sessionId: 'synthetic', configId: 'model-option', value: otherModel });
      assert.equal(result.selectedEffort, 'high');
      assert.deepEqual(
        result.effortOptions.map(({ value }) => value),
        ['high'],
      );
    } else if (model === defaultModel) {
      assert.equal(result.selectedEffort, 'low');
      assert.deepEqual(
        result.effortOptions.map(({ value }) => value),
        ['low'],
      );
    } else {
      assert.equal(result.message, 'custom_model');
      assert.equal(result.effortOptions, undefined);
    }
  }
  assert.ok(generation);
});
