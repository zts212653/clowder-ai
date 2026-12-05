import { addAbortListener } from 'node:events';
import { catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterDeclaration, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { captureInvocationPluginMcpCurrentness } from '../../../config/capabilities/invocation-plugin-mcp-view.js';
import { getRegisteredAcpConfig } from '../../../config/cat-config-loader.js';
import { resolveActiveProjectRoot } from '../../../utils/active-project-root.js';
import { captureAcpMcpSources } from '../../cats/services/agents/providers/acp/configuration/acp-mcp-source.js';
import { resolveDefaultClaudeMcpServerPath } from '../../cats/services/agents/providers/ClaudeAgentService.js';
import { captureClaudeMcpConfig } from '../../cats/services/agents/providers/claude-mcp-config.js';
import { captureCodexMcpInput } from '../../cats/services/agents/providers/codex-mcp-input.js';
import {
  type HostSessionImplementation,
  type SessionImplementationRegistry,
  sessionImplementationKey,
} from '../../cats/services/agents/session-contract/implementation-registry.js';
import type { AgentSessionProvider } from '../../cats/services/agents/session-contract/types.js';
import type { AgentService } from '../../cats/services/types.js';
import type { ModulePluginRuntime } from '../builtin-runtime/carriers/module-plugin-runtime.js';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import {
  type AgentAdapterSessionInvocation,
  type AgentAdapterSessionScope,
  createAgentAdapterV1SessionProvider,
} from './agent-adapter/agent-adapter-v1-session-provider.js';
import { readApprovedAgentArchive } from './agent-adapter-archive-identity.js';
import { kimiNativeMemberPreparation } from './agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { kimiAdapter } from './agent-adapter-official-clients.js';

type V1Action = Parameters<AgentAdapterSessionInvocation>[0];
export type ResolveAgentAdapterV1Grant = (
  admission: PluginRuntimeAdmission,
  declaration: AgentAdapterDeclaration,
) =>
  | {
      readonly requireExactSavedResume?: boolean | AgentSessionProvider['requiresExactSavedResume'];
      readonly restoreHistoryOnIdentityChange?: boolean;
      readonly requiresReopenForExecutionPreferences?: AgentSessionProvider['requiresReopenForExecutionPreferences'];
      readonly windowsProviderHosts?: true;
      readonly windowsProviderHostForTurn?: HostSessionImplementation['windowsProviderHostForTurn'];
      readonly sessionLifetime?: HostSessionImplementation['sessionLifetime'];
      readonly nativeDshPreferences?: true;
      finishNativeTurn?(request: {
        readonly catId: string;
        readonly lifetime: AbortSignal;
        readonly hostSession: AgentAdapterSessionScope;
        readonly signal: AbortSignal;
      }): Promise<void> | void;
      nativeRuntime(request: {
        readonly action: V1Action;
        readonly catId: string;
        readonly lifetime: AbortSignal;
        readonly packageRoot: string;
        readonly hostSession?: AgentAdapterSessionScope;
      }): AgentAdapterNativeRuntime | undefined;
    }
  | undefined;

export type AgentAdapterV1Grant = NonNullable<ReturnType<ResolveAgentAdapterV1Grant>>['nativeRuntime'];

export function registerAgentAdapterV1Session(
  admission: PluginRuntimeAdmission,
  registry: SessionImplementationRegistry,
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<
    ModulePluginRuntime,
    'agentAdapterV1' | 'agentAdapterV1PackageRoot' | 'invoke' | 'operationActivationSignal'
  >,
  resolveGrant?: ResolveAgentAdapterV1Grant,
): (() => void) | undefined {
  const { instance } = admission;
  const { pluginId, pluginInstanceId, packageDigest } = instance;
  const declaration = runtime.agentAdapterV1(pluginInstanceId, packageDigest);
  const lifetime = runtime.operationActivationSignal(pluginInstanceId);
  const packageRoot = runtime.agentAdapterV1PackageRoot(pluginInstanceId, packageDigest);
  if (!declaration || !packageRoot || !lifetime || lifetime.aborted) return;
  const approvedDigest = readApprovedAgentArchive(admission, packageRoot);
  const grant = resolveGrant?.(
    approvedDigest === packageDigest
      ? admission
      : {
          ...admission,
          instance: { ...instance, packageDigest: approvedDigest },
          packageRecord: { ...admission.packageRecord, packageDigest: approvedDigest },
        },
    declaration,
  );
  if (!grant) return;

  const assertCurrent = async () => {
    const active = (await inventory.readCurrentAuthority(pluginId))?.instance;
    lifetime.throwIfAborted();
    if (
      active?.pluginInstanceId !== pluginInstanceId ||
      active.packageDigest !== packageDigest ||
      active.lifecycleState !== 'installed' ||
      active.activationState !== 'enabled' ||
      active.runtimeState !== 'healthy' ||
      runtime.operationActivationSignal(pluginInstanceId) !== lifetime
    )
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
    return active.lifecycleRevision;
  };

  const ref = { pluginId, contributionId: declaration.id };
  const providers = new Map<string, HostSessionImplementation>();
  return registry.register(
    ref,
    ({ catId }) => {
      const current = providers.get(catId);
      if (current) return current;
      const sessionProvider = createAgentAdapterV1SessionProvider(
        async (action, params, callerSignal, hostSession) => {
          const lifecycleRevision = await assertCurrent();
          const abort = new AbortController();
          const signal = AbortSignal.any([lifetime, abort.signal, ...(callerSignal ? [callerSignal] : [])]);
          signal.throwIfAborted();
          const nativeRuntime = grant.nativeRuntime({ action, catId, lifetime, packageRoot, hostSession });
          const options = hostSession?.hostOptions;
          const saved = options?.executionPreferences;
          const input =
            action === 'startTurn' && grant.nativeDshPreferences && saved?.configurationSource === 'native_tool'
              ? {
                  ...params,
                  preferences: { model: saved.model, effort: options?.reasoningEffortOverride ?? saved.effort },
                }
              : params;
          const timer = setTimeout(
            () => abort.abort(new DOMException('Agent adapter action deadline exceeded', 'TimeoutError')),
            action === 'openSession' || action === 'release' ? 60_000 : 10_000,
          );
          timer.unref();
          let listener: ReturnType<typeof addAbortListener> | undefined;
          const cancellation = new Promise<never>((_, reject) => {
            listener = addAbortListener(signal, () => reject(signal.reason));
          });
          const response = await Promise.race([
            runtime.invoke(pluginInstanceId, action, input, { signal, nativeRuntime }),
            cancellation,
          ]).finally(() => {
            clearTimeout(timer);
            listener?.[Symbol.dispose]();
          });
          signal.throwIfAborted();
          if ((await assertCurrent()) !== lifecycleRevision)
            throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent adapter activation changed');
          const finish = grant.finishNativeTurn;
          if (
            action === 'startTurn' &&
            finish &&
            hostSession &&
            response &&
            typeof response === 'object' &&
            Symbol.asyncIterator in response
          ) {
            return (async function* () {
              try {
                yield* response as AsyncIterable<unknown>;
              } finally {
                await finish({ catId, lifetime, hostSession, signal });
              }
            })();
          }
          return response;
        },
        lifetime,
        grant,
      );
      const captureInvocationOptions: AgentService['captureInvocationOptions'] =
        pluginId === 'official.agent-claude-code'
          ? (input) =>
              captureClaudeMcpConfig({
                ...input,
                catId,
                mcpServerPath: process.env.CAT_CAFE_MCP_SERVER_PATH?.trim() || resolveDefaultClaudeMcpServerPath(),
              })
          : pluginId === 'official.agent-codex'
            ? async (input) => {
                if (
                  input.toolExecutionPolicy?.mode === 'read_only' ||
                  input.toolExecutionPolicy?.mode === 'plugin_native' ||
                  input.liveCompanion
                )
                  return {};
                return { frozenCodexMcpInput: await captureCodexMcpInput(catId, input.workingDirectory) };
              }
            : ['official.agent-kimi', 'official.agent-opencode', 'official.agent-dsh', 'official.agent-agy'].includes(
                  pluginId,
                )
              ? async (input) => {
                  const member = catRegistry.tryGet(catId)?.config;
                  if (
                    pluginId === kimiAdapter.pluginId &&
                    declaration.id === kimiAdapter.contributionId &&
                    member?.clientId === 'kimi' &&
                    member.carrier === 'cli'
                  )
                    return kimiNativeMemberPreparation(catId).nativePreparation.captureInvocationOptions(input);
                  if (member?.carrier !== 'acp') return {};
                  const projectRoot = resolveActiveProjectRoot();
                  const acpConfig = getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false });
                  const frozenAcpMcpServers = await captureAcpMcpSources({
                    projectRoot,
                    catId,
                    mcpSupport: input.mcpSupport ?? member.mcpSupport !== false,
                    mcpWhitelist: input.mcpWhitelist ?? acpConfig?.mcpWhitelist ?? [],
                    userProjectRoot: input.workingDirectory,
                  });
                  return {
                    frozenAcpMcpServers,
                    frozenAcpMcpCurrentness: captureInvocationPluginMcpCurrentness(frozenAcpMcpServers),
                  };
                }
              : undefined;
      const provider = {
        ...sessionProvider,
        ...(captureInvocationOptions ? { captureInvocationOptions } : {}),
        ...(grant.sessionLifetime ? { sessionLifetime: grant.sessionLifetime } : {}),
        ...(grant.windowsProviderHosts ? { windowsProviderHosts: grant.windowsProviderHosts } : {}),
        ...(grant.windowsProviderHostForTurn ? { windowsProviderHostForTurn: grant.windowsProviderHostForTurn } : {}),
      };
      providers.set(catId, provider);
      return provider;
    },
    JSON.stringify([sessionImplementationKey(ref), declaration.protocolVersion]),
  );
}
