import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { catRegistry, getCliEffortOptionsForProvider, inferGoogleModelEffort, isDshLauncher } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveByAccountRef } from '../config/account-resolver.js';
import { getRegisteredAcpConfig } from '../config/cat-config-loader.js';
import { resolveMemberEnvironment } from '../config/member-environment.js';
import type { createAgentAdapterAccess } from '../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { claudeV2CatalogRef } from '../domains/plugin/declared/agent-adapter-native/agent-adapter-claude-v2-canary.js';
import { dshDesktopAdapterRef } from '../domains/plugin/declared/official-dsh-adapter.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { resolveHeaderUserId } from '../utils/request-identity.js';
import { dshLauncherProfileState, dshProfileState } from './native-dsh-profile.js';
import { discoverNativeRuntimes } from './native-runtimes.js';
import { type CatalogTarget, probeRuntimeCatalog } from './runtime-catalog-probe.js';
import { parseClaudeModels, type RuntimeModelCatalog } from './runtime-model-catalog.js';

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
const savedDshModelPart = z
  .string()
  .trim()
  .min(1)
  .refine((part) => !part.startsWith('{') && !part.startsWith('['));
const savedDshModelRoute = z.tuple([savedDshModelPart, savedDshModelPart]);

function savedDshModelLabel(saved?: string) {
  const label = saved?.trim();
  if (!label || label.startsWith('{')) return;
  if (!label.startsWith('[')) return label;
  try {
    const route = savedDshModelRoute.safeParse(JSON.parse(label));
    return route.success ? route.data.join(' / ') : undefined;
  } catch {
    // Hide malformed saved route values.
    return;
  }
}

function savedOfficialDshCatalog(data: z.infer<typeof inputSchema>, root: string) {
  const { runtimeId } = data;
  const acpMemberId = runtimeId.startsWith('acp:') ? runtimeId.slice(4) : undefined;
  if (!acpMemberId && runtimeId !== 'dsh' && !/^dsh:[a-f0-9]{16}$/.test(runtimeId)) return;
  const memberId = acpMemberId ?? data.catId;
  const member = memberId ? catRegistry.tryGet(memberId)?.config : undefined;
  if (member?.carrier !== 'acp') return;
  const ref =
    member.agentProvider === undefined
      ? getRegisteredAcpConfig(member.id, root, { persistMigrations: false })?.agentProvider
      : member.agentProvider;
  if (ref !== dshDesktopAdapterRef) return;

  // Live Desktop model discovery belongs to the privileged plugin inspector.
  const saved = member.defaultModel;
  const label = savedDshModelLabel(saved);
  return {
    status: 'configured' as const,
    models: saved && label ? [{ value: saved, label }] : [],
    ...(saved && label ? { selectedModel: saved, selectedModelLabel: label } : {}),
    message: 'plugin_catalog_required',
  };
}

const ttl = 5 * 60_000;
export function createCatalogCache(probe: typeof probeRuntimeCatalog = probeRuntimeCatalog, now = Date.now) {
  const values = new Map<string, { at: number; value: RuntimeModelCatalog }>();
  const inflight = new Map<string, Promise<RuntimeModelCatalog>>();
  return async (key: string, target: CatalogTarget, refresh = false): Promise<RuntimeModelCatalog> => {
    const previous = values.get(key);
    if (!refresh && previous && now() - previous.at < ttl) return previous.value;
    const running = inflight.get(key);
    if (running) return running;
    if (inflight.size >= 3) return { status: 'unavailable', models: [], message: 'busy' };
    const promise = probe(target)
      .then((value) => {
        if (value.status === 'live') {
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
function modified(path: string) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
export function registerRuntimeCatalogRoute(
  app: FastifyInstance,
  claudeAdapters?: () => Pick<ReturnType<typeof createAgentAdapterAccess>, 'catalog' | 'catalogGeneration'>,
  discoverRuntimes = discoverNativeRuntimes,
) {
  const cached = createCatalogCache();
  const privateClaudeCatalog = createCatalogCache(async (target) => {
    const catalog = await claudeAdapters?.().catalog(claudeV2CatalogRef, target);
    if (!catalog) throw new Error('model_catalog_unavailable');
    const models = parseClaudeModels(catalog.models);
    return {
      status: models.length ? 'live' : 'unavailable',
      models,
      ...(models.length ? {} : { message: 'discovery_failed' }),
    };
  });
  app.post('/api/cats/runtime-models', async (request, reply) => {
    if (!resolveHeaderUserId(request)) return reply.code(401).send({ error: '需要登录后读取工具模型' });
    const parsed = inputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '模型查询参数无效' });
    const data = parsed.data,
      root = resolveActiveProjectRoot();
    const saved = savedOfficialDshCatalog(data, root);
    if (saved) return saved;
    const runtime = (await discoverRuntimes(root)).runtimes.find((item) => item.id === data.runtimeId);
    if (!runtime) return reply.code(404).send({ error: '运行工具不存在，请重新探测' });
    const fallback: RuntimeModelCatalog = {
      status: 'configured',
      models:
        'modelCatalog' in runtime && runtime.modelCatalog.length
          ? runtime.modelCatalog
          : runtime.models.map((value) => ({ value, label: value })),
    };
    if (data.accountRef) {
      const account = resolveByAccountRef(root, data.accountRef);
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
    const member = catRegistry.tryGet(data.catId ?? (runtime.id.startsWith('acp:') ? runtime.id.slice(4) : ''))?.config;
    // Desktop needs explicit route preparation before ACP may initialize; catalog reads never select a provider.
    if ('dshDesktop' in runtime && runtime.dshDesktop) return { ...fallback, message: 'configured_only' };
    if (data.customStartup || member?.cliConfigArgs?.length) return { ...fallback, message: 'custom_startup' };
    // Native streams cannot use ACP discovery. AGY ACP also needs its isolated
    // profile launch contract, so this read path only returns configured/reference models.
    if ('agyCarrier' in runtime || runtime.id === 'kimi' || runtime.id === 'opencode') {
      const isAgy = 'agyCarrier' in runtime;
      const configuredModel = 'configuredModel' in runtime ? runtime.configuredModel : undefined;
      const configuredEffort = 'configuredEffort' in runtime ? runtime.configuredEffort : undefined;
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
        ...('configuredThinkingEnabled' in runtime ? { thinkingEnabled: runtime.configuredThinkingEnabled } : {}),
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
    if (member?.cli?.command && !['codex', 'claude'].includes(member.cli.command) && !runtime.id.startsWith('acp:'))
      return { ...fallback, message: 'custom_startup' };
    if (!runtime.installed) return { ...fallback, status: 'unavailable', message: 'not_installed' };
    const acp = runtime.id.startsWith('acp:')
      ? getRegisteredAcpConfig(runtime.id.slice(4), root)
      : 'acp' in runtime
        ? runtime.acp
        : undefined;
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
    if (!runtime.command) return { ...fallback, status: 'unavailable', message: 'not_installed' };
    const target: CatalogTarget = {
      kind: runtime.id === 'codex' ? 'codex' : runtime.id === 'claude' ? 'claude' : 'acp',
      command: runtime.command,
      args: acp?.startupArgs ?? [],
      cwd: root,
      ...(env ? { env } : {}),
      ...(data.model ? { model: data.model } : {}),
    };
    const home = homedir(),
      codex = process.env.CODEX_HOME || join(home, '.codex'),
      claude = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    const key = JSON.stringify([
      target,
      codex,
      claude,
      process.env.DSH_HOME,
      modified(join(codex, 'config.toml')),
      modified(join(codex, 'auth.json')),
      modified(join(claude, 'settings.json')),
      modified(join(root, '.claude/settings.json')),
      modified(join(root, '.claude/settings.local.json')),
    ]);
    const adapter = target.kind === 'claude' ? claudeAdapters?.() : undefined;
    const generation = await adapter?.catalogGeneration(claudeV2CatalogRef);
    if (!generation && member?.agentProvider === 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk')
      return { ...fallback, message: 'plugin_unavailable' };
    const result = generation
      ? await privateClaudeCatalog(key + ':' + generation, target, data.refresh)
      : await cached(key, target, data.refresh);
    if (generation && (await adapter?.catalogGeneration(claudeV2CatalogRef)) !== generation)
      return { ...fallback, message: 'plugin_unavailable' };
    return {
      ...fallback,
      ...('configuredModel' in runtime
        ? {
            defaultModel: runtime.configuredModel,
            defaultEffort: 'configuredEffort' in runtime ? runtime.configuredEffort : undefined,
            defaultModelSource: 'tool_config' as const,
            defaultEffortSource: 'tool_config' as const,
          }
        : {}),
      ...result,
      models: result.models.length ? result.models : fallback.models,
    };
  });
}
