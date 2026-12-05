import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { AGENT_ACCESS_PLUGIN_ID, OFFICIAL_AGENT_ACCESS_OPERATIONS } from '@clowder-ai/agent-contract';
import { setup } from './helpers/agent-adapter-archive.js';

test('legacy inventory remains readable after Agent Access execution is retired', async (t) => {
  const { manager, runtime, install } = await setup(t);
  const pluginId = AGENT_ACCESS_PLUGIN_ID;
  await install({
    pluginId,
    extraDeclarations: {
      'agent-access.json': {
        protocolVersion: 1,
        operations: OFFICIAL_AGENT_ACCESS_OPERATIONS,
        transports: ['a2a'],
      },
    },
    actionNames: OFFICIAL_AGENT_ACCESS_OPERATIONS,
  });
  const { plugin } = await manager.get(pluginId);
  const before = (await runtime.inventoryStore.readCurrentAuthority(pluginId)).instance;
  await assert.rejects(
    manager.setEnabled(pluginId, { enabled: true, expectedRevision: plugin.lifecycleRevision }),
    /Legacy Agent Access runtime is retired/,
  );
  await assert.rejects(runtime.lifecycle.enable(before.pluginInstanceId, plugin.lifecycleRevision), {
    code: 'START_FAILED',
  });
  const after = (await runtime.inventoryStore.readCurrentAuthority(pluginId)).instance;
  assert.equal(after.pluginInstanceId, before.pluginInstanceId);
  assert.equal(after.packageDigest, before.packageDigest);
  assert.equal(after.lifecycleState, 'installed');
  assert.notEqual(after.runtimeState, 'healthy');
});

test('new distributions ship the independent Agent plugins without Agent Access', async () => {
  const { BUNDLED_PACKAGE_ARCHIVES } = await import('../dist/domains/plugin/bundled-package-index.js');
  const { OFFICIAL_BUNDLED_DEFAULTS, OFFICIAL_PLUGIN_POLICIES } = await import(
    '../dist/domains/plugin/official-catalog.js'
  );
  assert.equal(Object.hasOwn(BUNDLED_PACKAGE_ARCHIVES, 'agent-access'), false);
  await assert.rejects(stat(new URL('../dist/domains/plugin/bundled-packages/agent-access/', import.meta.url)), {
    code: 'ENOENT',
  });
  assert.equal(
    OFFICIAL_PLUGIN_POLICIES.some(({ pluginId }) => pluginId === AGENT_ACCESS_PLUGIN_ID),
    false,
  );
  assert.deepEqual(
    OFFICIAL_BUNDLED_DEFAULTS.map(({ pluginId }) => pluginId)
      .filter((pluginId) => pluginId.startsWith('official.agent-'))
      .sort(),
    ['a2a', 'agy', 'claude-code', 'codex', 'dsh', 'kimi', 'opencode'].map((client) => 'official.agent-' + client),
  );
});
