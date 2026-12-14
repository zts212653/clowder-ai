import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { getRegisteredAcpConfig } from '../../dist/config/cat-config-loader.js';
import { getCatModel } from '../../dist/config/cat-models.js';
import { createCodexAppServerTransport } from '../../dist/config/native-accounts/codex-app-server-session.js';
import { kimiNativeMemberPreparation } from '../../dist/config/native-accounts/kimi-member-preparation.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  officialFirstPartyPluginMetadata,
  resolveRuntimeMemberSessionRef,
} from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { createHostOfficialPluginCatalog } from '../../dist/domains/plugin/manager/host-official-catalog.js';
import { prepareHostInitialPlugins } from '../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { OFFICIAL_BUNDLED_DEFAULTS, OFFICIAL_BUNDLED_MANIFESTS } from '../../dist/domains/plugin/official-catalog.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/runtime-composition.js';

/** Open only the official archives shipped with this checkout. The caller owns the isolated project root. */
export async function openBundledAgentRuntime({
  projectRoot,
  pluginIds,
  signal = new AbortController().signal,
  pluginOperationChanged,
  grantAgentAdapterNativeRuntime,
  resolveAgentAdapterV2Transport,
  protectedNativeReadRoots,
}) {
  // This probe explicitly opens the requested Agents, so ask for them to be
  // enabled regardless of the distribution default policy.
  const bundledDefaults = OFFICIAL_BUNDLED_DEFAULTS.filter(({ pluginId }) => pluginIds.includes(pluginId)).map(
    (entry) => ({ ...entry, defaultEnabled: true }),
  );
  assert.equal(bundledDefaults.length, pluginIds.length, 'each requested Agent must be bundled');
  const registry = new SessionImplementationRegistry();
  const catalog = createHostOfficialPluginCatalog(async () => {
    throw new Error('Native member probes only admit the shipped official archive');
  });
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    agentSessionImplementations: registry,
    grantAgentAdapterNativeRuntime,
    resolveAgentAdapterV2Transport,
    protectedNativeReadRoots,
  });
  let closing;
  const close = () => (closing ??= runtime.shutdown('isolated_native_member_fixture'));
  try {
    const managerRuntime = createPluginManagerRuntimeComposition({
      runtime,
      catalogProvider: catalog,
      catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
      pluginOperationChanged,
    });
    const prepared = await prepareHostInitialPlugins({
      hostListening: Promise.resolve(),
      signal,
      runtime,
      managerRuntime,
      catalog,
      bundledDefaults,
      loadSelection: async () => ({ schemaVersion: 1, plugins: [] }),
      onFailure(id, error) {
        if (id !== 'initial-plugins') throw new Error(`Bundled Agent startup failed for ${id}`, { cause: error });
      },
    });
    await runtime.recoverAfterRestart();
    await runtime.lifecycle.drainRestartRecovery();
    await prepared.activate();
    const { manager } = managerRuntime;
    const installed = await Promise.all(pluginIds.map((id) => manager.get(id)));
    for (const { plugin } of installed) assert.equal(plugin.live, 'running', plugin.pluginId);
    return { manager, registry, runtime, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Resolve probe members the same way as the Host, with no fallback to in-process legacy carriers. */
export async function openRegisteredNativeMemberRuntime({
  projectRoot,
  configs,
  configRoot = projectRoot,
  memberIds = Object.keys(configs),
  protectedHostPaths = [],
  signal,
  log,
  resolveInstructions,
}) {
  const refs = new Map();
  for (const id of memberIds) {
    const config = configs[id];
    if (!config) continue;
    catRegistry.register(id, config);
    const acp =
      config.carrier === 'acp' ? getRegisteredAcpConfig(id, configRoot, { persistMigrations: false }) : undefined;
    const ref = resolveRuntimeMemberSessionRef(config, undefined, acp?.agentProvider);
    if (ref && 'pluginId' in ref && officialFirstPartyPluginMetadata(ref)) refs.set(id, ref);
  }
  const codex = createCodexAppServerTransport();
  const bundled = await openBundledAgentRuntime({
    projectRoot,
    pluginIds: [...new Set([...refs.values()].map(({ pluginId }) => pluginId))],
    signal,
    protectedNativeReadRoots: [resolve(projectRoot), ...protectedHostPaths],
    resolveAgentAdapterV2Transport: codex,
  });
  const services = new Map();
  return {
    manager: bundled.manager,
    registry: bundled.registry,
    runtime: bundled.runtime,
    async tryGetService(catId) {
      const ref = refs.get(catId);
      if (!ref || !bundled.registry.has(ref)) return;
      const existing = services.get(catId);
      if (existing) return existing;
      const config = configs[catId];
      const service = new RegisteredSessionAgentService({
        catId,
        ref,
        registry: bundled.registry,
        metadata: { provider: config.clientId, model: getCatModel(catId, config.defaultModel) },
        ...(ref.pluginId === 'official.agent-kimi' && config.carrier !== 'acp'
          ? kimiNativeMemberPreparation(catId)
          : {}),
        log,
        resolveInstructions,
      });
      await service.prepare();
      services.set(catId, service);
      return service;
    },
    async close() {
      try {
        await Promise.all(
          [...services.values()].map((service) => service.releaseAll('isolated_native_member_fixture')),
        );
      } finally {
        await bundled.close();
      }
    },
  };
}
