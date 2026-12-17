import { catRegistry, getCliEffortOptionsForProvider, inferGoogleModelEffort, isDshLauncher } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveByAccountRef } from '../config/account-resolver.js';
import { getRegisteredAcpConfig } from '../config/cat-config-loader.js';
import { resolveMemberEnvironment } from '../config/member-environment.js';
import { BUNDLED_AGENT_BINDINGS } from '../domains/plugin/bundled-plugin-definitions.js';
import {
  dshDesktopAdapterRef,
  officialFirstPartyPluginMetadata,
  resolveRuntimeMemberSessionRef,
} from '../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { resolveHeaderUserId } from '../utils/request-identity.js';
import { dshLauncherProfileState, dshProfileState } from './native-dsh-profile.js';
import { discoverNativeRuntimes } from './native-runtimes.js';
import {
  type CatalogSource,
  type CatalogTarget,
  catalogSource,
  uncachedCatalogGenerationPrefix,
} from './runtime-catalog-probe.js';
import type { RuntimeModelCatalog } from './runtime-model-catalog.js';

const inputSchema = z
  .object({
    runtimeId: z.string().max(160),
    catId: z.string().max(160).optional(),
    accountRef: z.string().max(160).optional(),
    model: z.string().max(512).optional(),
    customStartup: z.boolean().optional(),
    refresh: z.boolean().optional(),
  })
  .strict();
const ttl = 5 * 60_000;
// Published runtime IDs stay recognizable after retirement; only the active adapter grants a read.
const configuredCatalogAliases = BUNDLED_AGENT_BINDINGS.flatMap(({ pluginId, contributions }) =>
  contributions.flatMap(({ id, clientId, catalogConfigInputs }) =>
    catalogConfigInputs?.some(({ projection }) => projection)
      ? [{ id: clientId, clientId, ref: { pluginId, contributionId: id }, models: [] as string[] }]
      : [],
  ),
);
export interface RuntimeCatalogRouteOptions {
  /** Active package generation; undefined means the package is not available. */
  modelCatalogGeneration?: (source: CatalogSource, cwd: string) => Promise<string | undefined>;
  /** Active-package discovery; Host still executes the trusted command. */
  discoverModelCatalog?: (target: CatalogTarget) => Promise<RuntimeModelCatalog | undefined>;
  /** Test seam; production keeps the existing native discovery. */
  discoverRuntimes?: typeof discoverNativeRuntimes;
}
export function createCatalogCache(probe: (target: CatalogTarget) => Promise<RuntimeModelCatalog>, now = Date.now) {
  const values = new Map<string, { at: number; value: RuntimeModelCatalog }>();
  const inflight = new Map<string, Promise<RuntimeModelCatalog>>();
  return async (key: string, target: CatalogTarget, refresh = false, reusable = true): Promise<RuntimeModelCatalog> => {
    const previous = values.get(key);
    if (!refresh && previous && now() - previous.at < ttl) return previous.value;
    const running = inflight.get(key);
    if (running) return running;
    if (inflight.size >= 3) return { status: 'unavailable', models: [], message: 'busy' };
    const promise = probe(target)
      .then((value) => {
        if (reusable && value.status === 'live') {
          if (values.size >= 64) values.delete(values.keys().next().value!);
          values.set(key, { at: now(), value });
        } else values.delete(key);
        return value;
      })
      .catch(() => {
        values.delete(key);
        return previous
          ? {
              ...previous.value,
              status: 'configured' as const,
              message: 'refresh_failed',
              ...(previous.value.defaultModelStatus === undefined
                ? {}
                : {
                    defaultModel: undefined,
                    defaultModelLabel: undefined,
                    selectedModel: undefined,
                    selectedEffort: undefined,
                    selectedEffortLabel: undefined,
                    defaultEffort: undefined,
                    defaultEffortLabel: undefined,
                    defaultModelStatus: 'unreported' as const,
                  }),
            }
          : { status: 'unavailable' as const, models: [], message: 'discovery_failed' };
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  };
}
export function registerRuntimeCatalogRoute(app: FastifyInstance, options: RuntimeCatalogRouteOptions = {}) {
  const { discoverModelCatalog, modelCatalogGeneration } = options;
  const cached = discoverModelCatalog
    ? createCatalogCache(async (target) => {
        const value = await discoverModelCatalog(target);
        if (!value) throw new Error('model_catalog_unavailable');
        return value;
      })
    : undefined;
  app.post('/api/cats/runtime-models', async (request, reply) => {
    if (!resolveHeaderUserId(request)) return reply.code(401).send({ error: '需要登录后读取工具模型' });
    const parsed = inputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '模型查询参数无效' });
    const data = parsed.data,
      root = resolveActiveProjectRoot();
    const { runtimeId } = data;
    const acpMemberId = runtimeId.startsWith('acp:') ? runtimeId.slice(4) : undefined;
    if (acpMemberId || runtimeId === 'dsh' || /^dsh:[a-f0-9]{16}$/.test(runtimeId)) {
      const memberId = acpMemberId ?? data.catId;
      const member = memberId ? catRegistry.tryGet(memberId)?.config : undefined;
      if (member?.carrier === 'acp') {
        const ref =
          member.agentProvider === undefined
            ? getRegisteredAcpConfig(member.id, root, { persistMigrations: false })?.agentProvider
            : member.agentProvider;
        if (ref === dshDesktopAdapterRef) {
          // The privileged plugin inspector owns live routes. An older client can only read its saved choice here.
          const saved = member.defaultModel;
          const display = saved?.trim();
          let label = display?.startsWith('{') ? undefined : display;
          if (display?.startsWith('[')) {
            label = undefined;
            try {
              const part = z
                .string()
                .trim()
                .min(1)
                .refine((value) => !value.startsWith('{') && !value.startsWith('['));
              const route = z.tuple([part, part]).safeParse(JSON.parse(display));
              if (route.success) label = route.data.join(' / ');
            } catch {
              // Malformed serialized model values remain hidden from display.
            }
          }
          return {
            status: 'configured',
            models: saved && label ? [{ value: saved, label }] : [],
            ...(saved && label ? { selectedModel: saved, selectedModelLabel: label } : {}),
            message: 'plugin_catalog_required',
          };
        }
      }
    }
    const member = catRegistry.tryGet(acpMemberId ?? data.catId ?? '')?.config;
    const savedAcp = acpMemberId && member && getRegisteredAcpConfig(member.id, root, { persistMigrations: false });
    const savedAdapter =
      acpMemberId && member?.carrier === 'acp'
        ? resolveRuntimeMemberSessionRef(member, undefined, savedAcp ? savedAcp.agentProvider : undefined)
        : undefined;
    const { runtimes } = await (options.discoverRuntimes ?? discoverNativeRuntimes)(root);
    const savedCatalog =
      savedAdapter && 'pluginId' in savedAdapter && officialFirstPartyPluginMetadata(savedAdapter)
        ? savedAdapter
        : undefined;
    const nativeRuntime = runtimes.find((item) => item.id === runtimeId);
    const configuredRuntime = savedCatalog
      ? configuredCatalogAliases.find(
          ({ ref }) => ref.pluginId === savedCatalog.pluginId && ref.contributionId === savedCatalog.contributionId,
        )
      : nativeRuntime
        ? undefined
        : configuredCatalogAliases.find(({ id }) => id === runtimeId);
    const runtime = configuredRuntime ?? nativeRuntime;
    if (!runtime) return reply.code(404).send({ error: '运行工具不存在，请重新探测' });
    const catalogAdapter = configuredRuntime && savedCatalog;
    const kind = runtime.id === 'codex' || runtime.id === 'claude' ? runtime.id : 'acp';
    const catalogClient = kind !== 'acp' || configuredRuntime ? runtime.clientId : undefined;
    const fallback: RuntimeModelCatalog = {
      status: 'configured',
      models:
        'modelCatalog' in runtime && runtime.modelCatalog.length
          ? runtime.modelCatalog
          : runtime.models.map((value) => ({ value, label: value })),
    };
    const accountRef =
      data.accountRef ??
      (catalogAdapter && member?.configurationSource !== 'native_tool' ? member?.accountRef : undefined);
    if (accountRef) {
      const account = resolveByAccountRef(root, accountRef);
      if (!account) return { status: 'unavailable', models: [], message: 'account_unavailable' };
      const accountModels = (account?.models ?? []).map((value) => ({ value, label: value }));
      if ('agyCarrier' in runtime) {
        const selectedModel = data.model || undefined;
        const agyEfforts = selectedModel ? getCliEffortOptionsForProvider('google', selectedModel) : null;
        const selectedEffort = selectedModel ? (inferGoogleModelEffort(selectedModel) ?? undefined) : undefined;
        return {
          ...fallback,
          models: accountModels.length ? accountModels : fallback.models,
          ...(selectedModel ? { selectedModel } : {}),
          ...(selectedEffort ? { selectedEffort } : {}),
          ...(agyEfforts ? { effortOptions: agyEfforts.map((value) => ({ value, label: value })) } : {}),
          // Only report `account_catalog` when the account declares its own models;
          // falling back to AGY's static reference list stays unverified and manually overridable.
          message: accountModels.length ? 'account_catalog' : 'reference_catalog',
        };
      }
      return {
        ...fallback,
        models: accountModels,
        message: 'account_catalog',
      };
    }
    // Desktop needs explicit route preparation before ACP may initialize; catalog reads never select a provider.
    if ('dshDesktop' in runtime && runtime.dshDesktop) return { ...fallback, message: 'configured_only' };
    if (data.customStartup || member?.cliConfigArgs?.length) return { ...fallback, message: 'custom_startup' };
    // Native streams cannot use ACP discovery. AGY ACP also needs its isolated
    // profile launch contract, so this read path only returns configured/reference models.
    if ('agyCarrier' in runtime || runtime.id === 'opencode') {
      const isAgy = 'agyCarrier' in runtime;
      const configuredModel =
        'configuredModel' in runtime && typeof runtime.configuredModel === 'string'
          ? runtime.configuredModel
          : undefined;
      const configuredEffort =
        'configuredEffort' in runtime && typeof runtime.configuredEffort === 'string'
          ? runtime.configuredEffort
          : undefined;
      const selectedModel = data.model || configuredModel;
      const selected =
        'modelCatalog' in runtime ? runtime.modelCatalog.find((model) => model.value === selectedModel) : undefined;
      const agyFallbackEfforts =
        isAgy && selectedModel && !selected?.efforts
          ? getCliEffortOptionsForProvider('google', selectedModel)?.map((value) => ({ value, label: value }))
          : undefined;
      const agyFallbackEffort =
        isAgy && selectedModel && !selected?.defaultEffort
          ? (inferGoogleModelEffort(selectedModel) ?? undefined)
          : undefined;
      return {
        ...fallback,
        defaultModel: configuredModel,
        defaultEffort: configuredEffort,
        ...(!isAgy || configuredModel ? { defaultModelSource: 'tool_config' as const } : {}),
        ...(!isAgy || configuredEffort ? { defaultEffortSource: 'tool_config' as const } : {}),
        ...('modelCatalog' in runtime || isAgy
          ? {
              selectedModel,
              selectedEffort: selected?.defaultEffort ?? agyFallbackEffort,
              ...(!isAgy ? { selectedEffortSource: 'tool_config' as const } : {}),
              effortOptions: selected?.efforts ?? agyFallbackEfforts,
            }
          : {}),
        message: 'configured_only',
      };
    }
    // Arbitrary draft commands are never executable via this read-side API.
    if (
      !catalogAdapter &&
      !catalogClient &&
      member?.cli?.command &&
      !['codex', 'claude'].includes(member.cli.command) &&
      !runtime.id.startsWith('acp:')
    )
      return { ...fallback, message: 'custom_startup' };
    if ('installed' in runtime && !runtime.installed)
      return { ...fallback, status: 'unavailable', message: 'not_installed' };
    const acp = savedAcp || ('acp' in runtime ? runtime.acp : undefined);
    if (acp?.transport === 'httpstream') return { ...fallback, message: 'unsupported_transport' };
    const env = member ? resolveMemberEnvironment(member.env) : undefined;
    const privateDsh =
      acp &&
      env?.DSH_HOME &&
      isDshLauncher(acp.command, acp.startupArgs) &&
      acp.startupArgs[0] === '--profile' &&
      acp.startupArgs[1] === 'acp';
    const dshState = privateDsh
      ? dshProfileState(env.DSH_HOME)
      : runtime.id === 'dsh' && 'discoveryStatus' in runtime
        ? runtime.discoveryStatus
        : acp
          ? dshLauncherProfileState(acp.command, acp.startupArgs, root)
          : undefined;
    if (dshState && dshState !== 'configured')
      return {
        ...fallback,
        status: dshState === 'acp_profile_invalid' ? 'unavailable' : 'configured',
        message: dshState,
      };
    const command = 'command' in runtime ? runtime.command : undefined;
    if (!command && !configuredRuntime) return { ...fallback, status: 'unavailable', message: 'not_installed' };
    const target: CatalogTarget = {
      kind,
      ...(catalogAdapter ? { adapterRef: catalogAdapter } : catalogClient ? { catalogClient } : {}),
      command,
      args: acp?.startupArgs ?? [],
      cwd: root,
      ...(env ? { env } : {}),
      ...(data.model ? { model: data.model } : {}),
    };
    const configured = {
      ...fallback,
      ...('configuredModel' in runtime
        ? {
            defaultModel: runtime.configuredModel,
            defaultEffort: 'configuredEffort' in runtime ? runtime.configuredEffort : undefined,
            defaultModelSource: 'tool_config' as const,
            defaultEffortSource: 'tool_config' as const,
          }
        : {}),
    };
    const source = catalogSource(target);
    const generation = source && (await modelCatalogGeneration?.(source, target.cwd));
    if (!source || !generation || !cached) return { ...configured, message: 'plugin_unavailable' };
    const result = await cached(
      JSON.stringify([target, generation, dshState && process.env.DSH_HOME]),
      { ...target, generation },
      data.refresh,
      !generation.startsWith(uncachedCatalogGenerationPrefix),
    );
    if ((await modelCatalogGeneration?.(source, target.cwd)) !== generation)
      return { ...configured, message: 'plugin_unavailable' };
    return {
      ...configured,
      ...result,
      ...(result.status === 'unavailable' && target.kind === 'codex'
        ? { status: 'configured' as const, message: 'plugin_discovery_unavailable' }
        : {}),
      models: result.models.length ? result.models : fallback.models,
    };
  });
}
