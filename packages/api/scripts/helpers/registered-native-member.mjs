import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { usesNativeToolConfiguration } from '../../dist/config/cat-account-binding.js';
import { getRegisteredAcpConfig } from '../../dist/config/cat-config-loader.js';
import { getCatModel } from '../../dist/config/cat-models.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { kimiNativeMemberPreparation } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { createOpenCodeRunJsonTransport } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-opencode-run-json-transport.js';
import { claudeNativeMemberPreparation } from '../../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-profile-transport.js';
import { createClaudeSdkTransport } from '../../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { createCodexAppServerTransport } from '../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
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
import { resolveDefaultMcpServerPath } from '../../dist/mcp/mcp-server-path.js';

/** Open only the official archives shipped with this checkout. The caller owns the isolated project root. */
export async function openBundledAgentRuntime({
  projectRoot,
  pluginIds,
  signal = new AbortController().signal,
  pluginOperationChanged,
  grantAgentAdapterNativeRuntime,
  resolveAgentAdapterV2Transport,
}) {
  const bundledDefaults = OFFICIAL_BUNDLED_DEFAULTS.filter(({ pluginId }) => pluginIds.includes(pluginId));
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
  owner = 'fixture-user',
  mcpServerPath = resolveDefaultMcpServerPath(),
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
  const claude = createClaudeSdkTransport([resolve(projectRoot), ...protectedHostPaths], { owner, mcpServerPath });
  const opencode = createOpenCodeRunJsonTransport();
  const bundled = await openBundledAgentRuntime({
    projectRoot,
    pluginIds: [...new Set([...refs.values()].map(({ pluginId }) => pluginId))],
    signal,
    resolveAgentAdapterV2Transport: (...args) => codex(...args) ?? claude(...args) ?? opencode(...args),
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
        ...(ref.pluginId === 'official.agent-claude-code' &&
        ref.contributionId === 'claude-sdk' &&
        usesNativeToolConfiguration(config)
          ? claudeNativeMemberPreparation(catId, mcpServerPath)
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
