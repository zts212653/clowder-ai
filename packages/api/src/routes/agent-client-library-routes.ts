import { isDeepStrictEqual } from 'node:util';
import { agentAdapterEntries } from '@clowder-ai/agent-contract';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveByAccountRef } from '../config/account-resolver.js';
import {
  inspectAcpBootstrapDirectory,
  isExplicitAcpBootstrapRoot,
} from '../config/acp-bootstrap/acp-bootstrap-inspect.js';
import {
  type SessionImplementationRegistry,
  sessionImplementationKey,
} from '../domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  AGENT_PROVIDER_DECLARATION_FILE,
  type AgentClientProfile,
  parseAgentProviderDeclaration,
  parsePluginAgentRef,
  readAgentClientProfileList,
  readAgentProviderConfiguration,
} from '../domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import { BUNDLED_AGENT_BINDINGS } from '../domains/plugin/bundled-plugin-definitions.js';
import type { createAgentAdapterV2Access } from '../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { isVerifiedAgentArchive } from '../domains/plugin/declared/agent-adapter/verified-agent-archive.js';
import {
  officialFirstPartyPluginMetadata,
  resolveCanonicalFirstPartyPluginRef,
} from '../domains/plugin/declared/agent-adapter-official-clients.js';
import {
  readAgentClientLibraryConfiguration,
  resolveAgentClientLibrary,
} from '../domains/plugin/declared/agent-client-library.js';
import { readDeclaration } from '../domains/plugin/declared/declared-agent-session-providers.js';
import { resolvePackageFile } from '../domains/plugin/declared/declared-resource-paths.js';
import type { VerifiedPluginPackageLocator } from '../domains/plugin/external-runtime/types.js';
import type { PluginInventoryStore } from '../domains/plugin/host-inventory/ports.js';
import type { PluginRuntimeConfigurationPort } from '../domains/plugin/manifest-configuration-projection.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { resolveCatCafeDataRoot } from '../utils/cli-process-ownership.js';
import { pluginAccessError, requirePluginOwnerLocalAccess } from './plugin-access-guards.js';
import type { CatalogTarget } from './runtime-catalog-probe.js';
import { createCatalogCache } from './runtime-catalog-route.js';
import type { RuntimeModelCatalog } from './runtime-model-catalog.js';

const adapterRef = z
  .string()
  .max(256)
  .transform((value) => officialFirstPartyPluginMetadata(value)?.ref ?? parsePluginAgentRef(value))
  .refine((value) => value !== undefined);
const modelRequest = z
  .object({
    ref: adapterRef,
    catId: z.string().min(1).max(160).optional(),
    model: z.string().max(512).optional(),
    accountRef: z.string().max(160).optional(),
    customStartup: z.boolean().optional(),
    refresh: z.boolean().optional(),
  })
  .strict();

export function registerAgentClientLibraryRoutes(
  app: FastifyInstance,
  input: {
    inventory: PluginInventoryStore;
    packages: VerifiedPluginPackageLocator;
    configuration: Pick<PluginRuntimeConfigurationPort, 'readConfig'>;
    registry: SessionImplementationRegistry;
    agentAdaptersV2?: ReturnType<typeof createAgentAdapterV2Access>;
    waitForPlugin?: (pluginId: string) => Promise<void>;
    projectRoot?: () => string;
    probe?: (target: CatalogTarget) => Promise<RuntimeModelCatalog>;
  },
): void {
  const cached = input.probe && createCatalogCache(input.probe);
  app.post('/api/agent-providers/models', async (request, reply) => {
    const access = requirePluginOwnerLocalAccess(request, 'read');
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = modelRequest.safeParse(request.body);
    if (!parsed.success || !parsed.data.ref) return reply.code(400).send({ error: '插件模型查询参数无效' });
    const { ref, model, accountRef, refresh, catId } = parsed.data;
    // A restored member can be visible before its adapter has registered. Read fresh authority after startup.
    if (input.waitForPlugin && !input.registry.has(ref)) await input.waitForPlugin(ref.pluginId);
    const snapshot = await input.inventory.snapshot();
    const instance = snapshot.instances.find(
      (item) => item.pluginId === ref.pluginId && item.lifecycleState === 'installed',
    );
    const record = snapshot.packages.find((item) => item.packageDigest === instance?.packageDigest);
    if (
      !instance ||
      instance.activationState !== 'enabled' ||
      instance.configReadiness !== 'ready' ||
      !record?.manifest ||
      !input.registry.has(ref)
    )
      return reply.code(409).send({ error: '插件未启用或客户端尚未注册，请先修复插件配置' });
    if (parsed.data.customStartup)
      return { status: 'configured', models: [], message: 'custom_startup', contextDelivery: 'prompt_compatibility' };
    const adapters = input.agentAdaptersV2;
    const declaration = adapters?.declaration(instance.pluginInstanceId, instance.packageDigest);
    const adapter = declaration && agentAdapterEntries(declaration).find((entry) => entry.id === ref.contributionId);
    const root = (input.projectRoot ?? resolveActiveProjectRoot)();
    if (adapters && adapter && (!accountRef || adapter.operations.includes('options'))) {
      try {
        if (adapter.operations.includes('options')) {
          const value = await adapters.options(ref, {
            model,
            refresh,
            ...(accountRef && {
              account: { operator: access.operator, ref: accountRef, dataRoot: resolveCatCafeDataRoot() },
            }),
          });
          if (value) {
            const { configuredModel, configuredEffort } = value;
            const localEffort =
              !accountRef && configuredEffort && (!model || model === configuredModel)
                ? {
                    defaultEffort: configuredEffort,
                    defaultEffortLabel: configuredEffort,
                    defaultEffortSource: 'tool_config' as const,
                  }
                : {};
            const result = {
              status: 'live' as const,
              ...value,
              ...localEffort,
              // Keep the first-run catalog shape identical across catalog-only and
              // options-only adapters: a reported default model is always present
              // when the adapter knows one.
              ...(configuredModel
                ? {
                    defaultModel: configuredModel,
                    defaultModelLabel: configuredModel,
                    defaultModelStatus: 'reported' as const,
                    defaultModelSource: 'tool_config' as const,
                  }
                : {}),
            };
            // An options declaration may know only the configured entry while the same
            // contribution declares a catalog that can enumerate every available model.
            // Upgrade only when the catalog actually adds choices; any probe failure keeps
            // the already-usable options result.
            if (!accountRef && value.models.length <= 1 && adapter.operations.includes('catalog')) {
              try {
                const catalog = await adapters.catalog(ref, { cwd: root, model, ...(catId && { catId }) });
                if (catalog && catalog.status !== 'unavailable' && catalog.models.length > value.models.length) {
                  const sameDefault = !catalog.defaultModel || catalog.defaultModel === configuredModel;
                  return {
                    ...catalog,
                    ...(value.defaultServiceTier && !catalog.defaultServiceTier
                      ? { defaultServiceTier: value.defaultServiceTier }
                      : {}),
                    ...(value.defaultServiceTierLabel && !catalog.defaultServiceTierLabel
                      ? { defaultServiceTierLabel: value.defaultServiceTierLabel }
                      : {}),
                    ...(value.serviceTiers && { serviceTiers: value.serviceTiers }),
                    ...(value.effortOptions && !catalog.effortOptions
                      ? { effortOptions: value.effortOptions }
                      : {}),
                    ...(sameDefault && !catalog.defaultEffort && !catalog.defaultEffortLabel ? localEffort : {}),
                    ...(configuredModel && !catalog.defaultModel
                      ? {
                          defaultModel: configuredModel,
                          defaultModelLabel: configuredModel,
                          defaultModelStatus: 'reported' as const,
                          defaultModelSource: 'tool_config' as const,
                        }
                      : {}),
                  };
                }
              } catch {
                // The options result remains the truthful fallback.
              }
            }
            return result;
          }
        }
        if (!accountRef && adapter.operations.includes('catalog')) {
          const catalog = await adapters.catalog(ref, { cwd: root, model, ...(catId && { catId }) });
          if (catalog) return catalog;
        }
        return { status: 'unavailable', models: [], message: 'options_unavailable' };
      } catch (err) {
        request.log.warn(
          { err, pluginId: ref.pluginId, contributionId: ref.contributionId },
          'agent_provider_models_unavailable',
        );
        return reply.code(409).send({ error: '插件模型选项暂不可用' });
      }
    }
    if (accountRef) {
      const account = resolveByAccountRef(root, accountRef);
      return {
        status: account ? 'configured' : 'unavailable',
        models: (account?.models ?? []).map((value) => ({ value, label: value })),
        message: account ? 'account_catalog' : 'account_unavailable',
        contextDelivery: 'prompt_compatibility',
      };
    }
    const packageUnavailable = {
      status: 'configured' as const,
      models: [],
      message: 'plugin_unavailable',
      contextDelivery: 'prompt_compatibility' as const,
    };
    if (!cached) return packageUnavailable;
    let located: Awaited<ReturnType<VerifiedPluginPackageLocator['resolveInstalledPackage']>> | undefined;
    try {
      located = await input.packages.resolveInstalledPackage(record.packageDigest);
      if (!isDeepStrictEqual(located.manifest, record.manifest)) throw new Error('ACP 插件包权威不一致');
      await located.verifyIntegrity();
      const raw = await readDeclaration(
        await resolvePackageFile(located.rootDir, AGENT_PROVIDER_DECLARATION_FILE, 'Agent provider declaration'),
      );
      await located.verifyIntegrity();
      const declared = parseAgentProviderDeclaration(raw, { packageRoot: located.rootDir });
      if (!declared.ok) throw new Error(declared.reason);
      const profiles = await resolveAgentClientLibrary({
        declaration: declared.declaration,
        admission: { instance, packageRecord: { ...record, manifest: record.manifest } },
        packageRoot: located.rootDir,
        configuration: input.configuration,
      });
      const profile = profiles.find((item) => item.id === ref.contributionId);
      if (!profile) return reply.code(409).send({ error: '插件客户端不存在，请重新读取工具列表' });
      const target: CatalogTarget = {
        kind: 'acp' as const,
        command: profile.acp.command,
        args: profile.acp.startupArgs,
        cwd: root,
        ...(model ? { model } : {}),
      };
      const key = JSON.stringify([
        access.operator,
        record.packageDigest,
        instance.pluginInstanceId,
        instance.lifecycleRevision,
        profile.acp,
        target,
      ]);
      const result = await cached(key, target, refresh);
      const current = (await input.inventory.snapshot()).instances.find(
        (item) => item.pluginInstanceId === instance.pluginInstanceId && item.lifecycleState === 'installed',
      );
      if (
        !current ||
        current.activationState !== 'enabled' ||
        current.lifecycleRevision !== instance.lifecycleRevision ||
        current.packageDigest !== instance.packageDigest ||
        !input.registry.has(ref)
      )
        return packageUnavailable;
      return { ...result, contextDelivery: 'prompt_compatibility' as const };
    } catch {
      return reply.code(409).send({ error: '插件程序包或连接配置不可用，请修正后重新读取模型' });
    } finally {
      await located?.release();
    }
  });
  if (input.agentAdaptersV2) {
    const adapters = input.agentAdaptersV2;
    app.post('/api/agent-providers/detect', async (request, reply) => {
      const access = requirePluginOwnerLocalAccess(request, 'read');
      if ('error' in access) return pluginAccessError(reply, access);
      const result = z.strictObject({ ref: adapterRef }).safeParse(request.body);
      if (!result.success || !result.data.ref) return reply.code(400).send({ error: '插件来源无效' });
      const ref = result.data.ref;
      try {
        const [description, detection] = await Promise.all([adapters.describe(ref), adapters.detect(ref)]);
        return { description, detection };
      } catch {
        return reply.code(409).send({ error: '插件探测暂不可用' });
      }
    });
    app.post('/api/agent-providers/account-plan', async (request, reply) => {
      const access = requirePluginOwnerLocalAccess(request, 'write');
      if ('error' in access) return pluginAccessError(reply, access);
      const result = z
        .strictObject({ ref: adapterRef, accountRef: z.string().trim().min(1).max(160) })
        .safeParse(request.body);
      if (!result.success || !result.data.ref) return reply.code(400).send({ error: '插件账号参数无效' });
      try {
        const { protocols, credentialFiles, login } = await adapters.account(result.data.ref, {
          ref: result.data.accountRef,
          operator: access.operator,
          dataRoot: resolveCatCafeDataRoot(),
        });
        return { protocols, credentialFiles, login };
      } catch {
        return reply.code(409).send({ error: '插件账号方案暂不可用' });
      }
    });
  }
  app.post('/api/agent-providers/bootstrap-check', async (request, reply) => {
    const access = requirePluginOwnerLocalAccess(request, 'write');
    if ('error' in access) return pluginAccessError(reply, access);
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'root'))
      return reply.code(400).send({ error: 'Invalid directory check' });
    const root = (body as { root?: unknown }).root;
    if (root !== undefined && (typeof root !== 'string' || !isExplicitAcpBootstrapRoot(root))) {
      return reply.code(400).send({ error: '引导目录必须是本机绝对路径。' });
    }
    return inspectAcpBootstrapDirectory(root);
  });
  app.get('/api/agent-providers', async (request, reply) => {
    const access = requirePluginOwnerLocalAccess(request, 'read');
    if ('error' in access) return pluginAccessError(reply, access);
    const snapshot = await input.inventory.snapshot({ currentOnly: true });
    const libraries = [];
    for (const instance of snapshot.instances.filter((instance) => instance.lifecycleState === 'installed')) {
      const record = snapshot.packages.find((record) => record.packageDigest === instance.packageDigest);
      if (!record?.manifest) continue;
      const pluginName = record.manifest.name;
      const adapter = input.agentAdaptersV2?.declaration(instance.pluginInstanceId, instance.packageDigest);
      if (adapter) {
        libraries.push({
          pluginId: instance.pluginId,
          presets: [],
          configurationKey: null,
          clients: agentAdapterEntries(adapter).map((entry) => {
            const ref = { pluginId: instance.pluginId, contributionId: entry.id };
            const isFirstParty = isVerifiedAgentArchive({ instance, packageRecord: record }, entry);
            return {
              id: entry.id,
              name: pluginName,
              ref: sessionImplementationKey(ref),
              protocolVersion: adapter.protocolVersion,
              available: input.registry.has(ref) && (isFirstParty || !officialFirstPartyPluginMetadata(ref)),
              ...('clientId' in entry ? { clientId: entry.clientId, carriers: entry.carriers, isFirstParty } : {}),
            };
          }),
        });
        continue;
      }
      const metadata = record.agentClientMetadata;
      if (metadata === null) continue;
      let configurationKey: string | null = null;
      let defaultClient: AgentClientProfile | undefined;
      try {
        if (metadata === undefined) throw new Error('ACP 插件目录尚未登记，请修复插件或重启 Host。');
        if ('error' in metadata) throw new Error(metadata.error);
        const { catalog } = metadata;
        configurationKey = catalog.configurationKey;
        defaultClient = catalog.defaultClient;
        if (configurationKey === null && defaultClient?.permissionPolicy === 'auto_allow')
          throw new Error('ACP 权限自动允许需要 owner 显式保存选择，不能来自插件声明');
        let profiles = catalog.clients;
        if (configurationKey !== null) {
          const { value, ownerSaved } = await readAgentClientLibraryConfiguration({
            declaration: defaultClient
              ? { id: defaultClient.id, transport: 'acp', acp: defaultClient, configurationKey }
              : { configurationKey },
            admission: { instance, packageRecord: { ...record, manifest: record.manifest } },
            configuration: input.configuration,
          });
          const configured = defaultClient
            ? [{ ...defaultClient, ...readAgentProviderConfiguration(value, defaultClient) }]
            : readAgentClientProfileList(value);
          if (!ownerSaved && configured.some((profile) => profile.permissionPolicy === 'auto_allow'))
            throw new Error('ACP 权限自动允许需要 owner 显式保存选择，不能来自插件默认配置');
          profiles = configured;
        }
        libraries.push({
          pluginId: instance.pluginId,
          presets: catalog.presets,
          ...(defaultClient ? { configurationMode: 'single' as const, defaultClient } : {}),
          configurationKey,
          clients: profiles.map((profile) => ({
            id: profile.id,
            name: profile.name ?? (defaultClient ? pluginName : profile.id),
            ref: `plugin:${instance.pluginId}/${profile.id}`,
            protocolVersion: 1,
            available: input.registry.has({ pluginId: instance.pluginId, contributionId: profile.id }),
          })),
        });
      } catch (error) {
        libraries.push({
          pluginId: instance.pluginId,
          configurationKey,
          ...(defaultClient ? { configurationMode: 'single' as const, defaultClient } : {}),
          clients: [],
          error:
            error instanceof Error
              ? `${defaultClient ? 'ACP 客户端配置无效：' : ''}${error.message}`
              : 'ACP 插件目录读取失败',
        });
      }
    }
    const implicitBindings = BUNDLED_AGENT_BINDINGS.flatMap(({ pluginId, contributions }) =>
      contributions.flatMap(({ id, clientId, carriers }) => {
        const ref = sessionImplementationKey({ pluginId, contributionId: id });
        return carriers.flatMap((carrier) => {
          const candidate = resolveCanonicalFirstPartyPluginRef(clientId, carrier);
          return candidate && sessionImplementationKey(candidate) === ref ? [{ clientId, carrier, ref }] : [];
        });
      }),
    );
    return { libraries, implicitBindings };
  });
}
