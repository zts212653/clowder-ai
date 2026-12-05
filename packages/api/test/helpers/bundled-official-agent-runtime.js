import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createHostOfficialPluginCatalog } from '../../dist/domains/plugin/manager/host-official-catalog.js';
import { prepareHostInitialPlugins } from '../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { OFFICIAL_BUNDLED_DEFAULTS, OFFICIAL_BUNDLED_MANIFESTS } from '../../dist/domains/plugin/official-catalog.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/runtime-composition.js';

export async function setupBundledOfficialAgentRuntime(
  t,
  pluginIds,
  { grantAgentAdapterNativeRuntime, resolveAgentAdapterV2Transport } = {},
) {
  const registry = new SessionImplementationRegistry();
  const parent = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(parent, 'official-agent-worker-test-'));
  const catalog = createHostOfficialPluginCatalog(async () => {
    throw new Error('unexpected catalog access in the offline fixture');
  });
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    agentSessionImplementations: registry,
    grantAgentAdapterNativeRuntime,
    resolveAgentAdapterV2Transport,
  });
  t.after(async () => {
    try {
      await runtime.shutdown('test');
    } finally {
      assert.equal(dirname(projectRoot), parent);
      await rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const managerRuntime = createPluginManagerRuntimeComposition({
    runtime,
    catalogProvider: catalog,
    catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
  });
  const bundledDefaults = OFFICIAL_BUNDLED_DEFAULTS.filter(({ pluginId }) => pluginIds.includes(pluginId));
  assert.equal(bundledDefaults.length, pluginIds.length);
  const prepared = await prepareHostInitialPlugins({
    hostListening: Promise.resolve(),
    signal: t.signal,
    runtime,
    managerRuntime,
    catalog,
    bundledDefaults,
    loadSelection: async () => ({ schemaVersion: 1, plugins: [] }),
    onFailure(id, error) {
      if (id !== 'initial-plugins') throw new Error('offline startup failed for ' + id, { cause: error });
    },
  });
  await runtime.recoverAfterRestart();
  await prepared.activate();
  const { manager } = managerRuntime;
  const installed = await Promise.all(pluginIds.map((id) => manager.get(id)));
  for (const { plugin } of installed) assert.equal(plugin.live, 'running');
  const setEnabled = async (pluginId, enabled) => {
    const { plugin } = await manager.get(pluginId);
    await manager.setEnabled(pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
  };
  return { manager, registry, runtime, projectRoot, setEnabled };
}
