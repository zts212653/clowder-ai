import { catRegistry, createCatId } from '@cat-cafe/shared';
import {
  type AgentAdapterEntry,
  type AgentAdapterNativeRuntime,
  type AgentAdapterOperation,
  agentAdapterLocalSessionSchema,
} from '@clowder-ai/agent-contract';
import { captureInvocationPluginMcpCurrentness } from '../../../../config/capabilities/invocation-plugin-mcp-view.js';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveDefaultMcpServerPath } from '../../../../mcp/mcp-server-path.js';
import { resolveActiveProjectRoot } from '../../../../utils/active-project-root.js';
import { dshDesktopL0Compatibility } from '../../../../utils/dsh-desktop-launch.js';
import { captureAcpMcpSources } from '../../../cats/services/agents/providers/acp/configuration/acp-mcp-source.js';
import { captureClaudeMcpConfig } from '../../../cats/services/agents/providers/claude-mcp-config.js';
import { captureCodexMcpInput } from '../../../cats/services/agents/providers/codex-mcp-input.js';
import type { HostSessionImplementation } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { ToolExecutionPolicy } from '../../../cats/services/types.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import type { ResolveAgentAdapterV2Transport } from '../agent-adapter/agent-adapter-access.js';
import { boundCatalogProbe, createDeclaredCatalogReader } from '../agent-adapter/declared-catalog-reader.js';
import { createDeclaredLocalSessionHistory } from '../agent-adapter/declared-local-session-history.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import { officialNativeClients, resolveRuntimeMemberSessionRef } from '../agent-adapter-official-clients.js';
import {
  type AgentAdapterSessionInvocation,
  type AgentAdapterSessionScope,
  createAgentAdapterSessionProvider,
} from '../agent-adapter-session-provider.js';
import { supportsAgyCliToolPolicy } from './agent-adapter-agy-native-grant.js';
import { usesKimiWorkspaceAcp } from './agent-adapter-kimi-acp-grant.js';
import { kimiNativeMemberPreparation } from './agent-adapter-kimi-native-grant.js';
import { grantKimiNativeControl } from './agent-adapter-kimi-standard-acp-grant.js';
import { grantAgentAdapterNativeRuntime } from './agent-adapter-native-grant.js';
import { grantOpenCodeNativeControl } from './agent-adapter-opencode-acp-grant.js';
import { verifyOfficialNativeSession } from './verified-native-session-behavior.js';

type GrantRequest = Parameters<AgentAdapterRuntimeGrant>[0];
type CaptureOptions = NonNullable<HostSessionImplementation['captureInvocationOptions']>;
type SessionPolicy = {
  contextIdentity?: HostSessionImplementation['contextIdentity'];
  contextCapability?: HostSessionImplementation['contextCapability'];
  requireExactSavedResume?: 'registered-acp' | 'always';
  restoreHistoryOnIdentityChange?: boolean;
  requiresReopenForExecutionPreferences?: HostSessionImplementation['requiresReopenForExecutionPreferences'];
  sessionLifetime?: 'turn';
  windowsProviderHosts?: true;
  windowsProviderHostForTurn?: HostSessionImplementation['windowsProviderHostForTurn'];
  captureOptions?: (catId: string, input: Parameters<CaptureOptions>[0]) => ReturnType<CaptureOptions>;
  supportsToolExecutionPolicy?: (
    catId: string,
    policy: ToolExecutionPolicy,
    adapter: { pluginId: string; contributionId: string },
  ) => boolean;
  configureStdio?: boolean;
};

async function freezeAcpOptions(catId: string, input: Parameters<CaptureOptions>[0]) {
  const member = catRegistry.tryGet(catId)?.config;
  if (member?.carrier !== 'acp') return {};
  const projectRoot = resolveActiveProjectRoot();
  const acp = getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false });
  const frozenAcpMcpServers = await captureAcpMcpSources({
    projectRoot,
    catId,
    mcpSupport: input.mcpSupport ?? member.mcpSupport !== false,
    mcpWhitelist: input.mcpWhitelist ?? acp?.mcpWhitelist ?? [],
    userProjectRoot: input.workingDirectory,
  });
  return {
    frozenAcpMcpServers,
    frozenAcpMcpCurrentness: captureInvocationPluginMcpCurrentness(frozenAcpMcpServers),
  };
}

const supportsReadOnlyCli: NonNullable<SessionPolicy['supportsToolExecutionPolicy']> = (catId, policy, adapter) => {
  const member = catRegistry.tryGet(catId)?.config;
  if (policy.mode !== 'read_only' || member?.carrier !== 'cli') return false;
  const ref = resolveRuntimeMemberSessionRef(member);
  return (
    !!ref && 'pluginId' in ref && ref.pluginId === adapter.pluginId && ref.contributionId === adapter.contributionId
  );
};

// Carry forward the Host policies already used by the launch grants during the protocol migration.
const sessionPolicies: Record<(typeof officialNativeClients)[number]['command'], SessionPolicy> = {
  agy: {
    requireExactSavedResume: 'always',
    sessionLifetime: 'turn',
    captureOptions: freezeAcpOptions,
    supportsToolExecutionPolicy: (catId, policy) => supportsAgyCliToolPolicy(catRegistry.tryGet(catId)?.config, policy),
  },
  claude: {
    restoreHistoryOnIdentityChange: true,
    contextIdentity: { provider: 'anthropic', carrier: 'print_sdk' },
    windowsProviderHosts: true,
    supportsToolExecutionPolicy: supportsReadOnlyCli,
    captureOptions(catId, input) {
      return captureClaudeMcpConfig({
        ...input,
        catId,
        mcpServerPath: process.env.CAT_CAFE_MCP_SERVER_PATH?.trim() || resolveDefaultMcpServerPath(),
      });
    },
  },
  codex: {
    contextIdentity: { provider: 'openai', carrier: 'exec_json' },
    contextCapability: () => ({
      provider: 'openai',
      carrier: 'exec_json',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: true,
      nativeCompressionControl: false,
      observesCompression: false,
      reason: 'Codex CLI reports current context in the admitted rollout turn',
    }),
    windowsProviderHosts: true,
    supportsToolExecutionPolicy: supportsReadOnlyCli,
    async captureOptions(catId, input) {
      if (
        input.toolExecutionPolicy?.mode === 'read_only' ||
        input.toolExecutionPolicy?.mode === 'plugin_native' ||
        input.liveCompanion
      )
        return {};
      return { frozenCodexMcpInput: await captureCodexMcpInput(catId, input.workingDirectory) };
    },
  },
  dsh: {
    requireExactSavedResume: 'registered-acp',
    captureOptions: freezeAcpOptions,
    configureStdio: true,
    windowsProviderHostForTurn(options) {
      const saved = options.registeredAcpLaunch;
      return Boolean(
        process.platform === 'win32' &&
          saved &&
          !options.executionAccount &&
          saved.config.transport !== 'httpstream' &&
          dshDesktopL0Compatibility(saved.config.command, saved.config.startupArgs)?.supported,
      );
    },
  },
  kimi: {
    restoreHistoryOnIdentityChange: true,
    requiresReopenForExecutionPreferences(previous, next) {
      return previous?.carrier !== next?.carrier;
    },
    windowsProviderHostForTurn(options) {
      return (
        process.platform === 'win32' &&
        options.executionPreferences?.carrier === 'cli' &&
        !usesKimiWorkspaceAcp(options.executionPreferences, options.executionAccount)
      );
    },
    captureOptions(catId, input) {
      return catRegistry.tryGet(catId)?.config.carrier === 'cli'
        ? kimiNativeMemberPreparation(createCatId(catId)).nativePreparation.captureInvocationOptions(input)
        : freezeAcpOptions(catId, input);
    },
  },
  opencode: { captureOptions: freezeAcpOptions },
};

const supportedGrantActions: Partial<Record<AgentAdapterOperation, GrantRequest['action']>> = {
  describe: 'describe',
  detect: 'detect',
  catalog: 'modelCatalog',
  openSession: 'openSession',
  startTurn: 'startTurn',
  input: 'input',
  inspectInput: 'inspectInput',
  listLocalSessions: 'listLocalSessions',
  inspectLocalSession: 'inspectLocalSession',
  cancel: 'cancel',
  release: 'release',
  quota: 'quota',
};

export function createUnifiedSessionGrant({
  admission,
  entry,
  packageRoot,
  grant = grantAgentAdapterNativeRuntime,
}: {
  admission: PluginRuntimeAdmission;
  entry: AgentAdapterEntry;
  packageRoot?: string;
  grant?: AgentAdapterRuntimeGrant;
}) {
  const { instance, packageRecord } = admission;
  const client = officialNativeClients.find(
    ({ pluginId, contributionId }) => pluginId === instance.pluginId && contributionId === entry.id,
  );
  if (!client) return;
  const officialNativeSessionProof = verifyOfficialNativeSession(admission, entry);
  if (!officialNativeSessionProof) return;
  const coordinates = {
    pluginId: instance.pluginId,
    contributionId: entry.id,
    pluginInstanceId: instance.pluginInstanceId,
    packageDigest: instance.packageDigest,
    packageProvenance: packageRecord.provenance,
    officialNativeSessionProof,
    packageRoot,
  };
  const options = sessionPolicies[client.command];
  const catalogProbe = boundCatalogProbe(instance.pluginId, entry);

  return {
    createProvider(
      catId: string,
      lifetime: AbortSignal,
      invoke: AgentAdapterSessionInvocation,
      invokeControl: Parameters<ResolveAgentAdapterV2Transport>[2],
    ): HostSessionImplementation {
      const provider = createAgentAdapterSessionProvider(invoke, lifetime, {
        ...options,
        declaresInput: entry.operations.includes('input'),
        declaresInspectInput: entry.operations.includes('inspectInput'),
        continuityPreflight: entry.operations.includes('inspectSessionContinuity'),
        requiredToolsPreflight: 'capabilities' in entry && entry.capabilities?.requiredToolsPreflight === true,
        declaresProviderSummary: 'capabilities' in entry && entry.capabilities?.providerSummary === true,
        nativeLivenessWarnings: 'carriers' in entry && entry.carriers.includes('cli'),
        nativeContextUsage: options.contextCapability !== undefined,
        acceptsNativeCompaction: 'capabilities' in entry && entry.capabilities?.nativeCompaction === true,
      });
      const {
        contextIdentity,
        sessionLifetime,
        windowsProviderHosts,
        windowsProviderHostForTurn,
        captureOptions,
        supportsToolExecutionPolicy,
      } = options;
      const member = catRegistry.tryGet(catId)?.config;
      const nativeControl =
        member?.carrier === 'acp'
          ? client.command === 'kimi'
            ? grantKimiNativeControl(catId, lifetime)
            : client.command === 'opencode'
              ? grantOpenCodeNativeControl(catId, instance.pluginInstanceId, lifetime, invokeControl)
              : undefined
          : undefined;
      return {
        ...provider,
        ...(nativeControl ? { nativeControl } : {}),
        get contextIdentity() {
          return lifetime.aborted ? undefined : contextIdentity;
        },
        get contextCapability() {
          return lifetime.aborted ? undefined : options.contextCapability;
        },
        ...(sessionLifetime ? { sessionLifetime } : {}),
        ...(windowsProviderHosts ? { windowsProviderHosts } : {}),
        ...(windowsProviderHostForTurn ? { windowsProviderHostForTurn } : {}),
        ...(captureOptions ? { captureInvocationOptions: (input) => captureOptions(catId, input) } : {}),
        ...(supportsToolExecutionPolicy
          ? {
              supportsToolExecutionPolicy: (policy) =>
                !lifetime.aborted && supportsToolExecutionPolicy(catId, policy, client),
            }
          : {}),
      };
    },
    grantCatalog(target: { cwd: string; command: string }, signal: AbortSignal) {
      return catalogProbe ? { readCatalog: createDeclaredCatalogReader(catalogProbe, target, signal) } : undefined;
    },
    grant(
      lifetime: AbortSignal,
      operation: AgentAdapterOperation,
      context: Pick<GrantRequest, 'catId' | 'hostSession' | 'account' | 'localSession'> = {},
    ): AgentAdapterNativeRuntime | undefined {
      const action = supportedGrantActions[operation];
      if (!action || !entry.operations.includes(operation)) return;
      lifetime.throwIfAborted();
      if (
        (action === 'listLocalSessions' || action === 'inspectLocalSession') &&
        'localSessionHistory' in entry &&
        entry.localSessionHistory &&
        entry.sessionIdPattern &&
        context.localSession
      ) {
        const clientId = agentAdapterLocalSessionSchema.shape.clientId.safeParse(entry.clientId);
        const localSessions = clientId.success
          ? createDeclaredLocalSessionHistory(
              entry.localSessionHistory,
              entry.sessionIdPattern,
              clientId.data,
              context.localSession,
              lifetime,
            )
          : undefined;
        return localSessions ? { localSessions } : undefined;
      }
      const quotaTerminal = context.account?.quotaTerminal;
      if (action === 'quota' && quotaTerminal) {
        return {
          terminal: {
            capture: (input, signal) => quotaTerminal.capture(input, AbortSignal.any([lifetime, signal])),
          },
        };
      }
      const quotaRequest = context.account?.quotaRequest;
      if (action === 'quota' && quotaRequest) {
        return { requestJson: (input, signal) => quotaRequest(input, AbortSignal.any([lifetime, signal])) };
      }
      const native = grant({ ...coordinates, ...context, action, activationSignal: lifetime });
      if (!native && (action === 'openSession' || action === 'startTurn'))
        throw new HostProviderLaunchRejected('当前成员没有可用的原生会话授权。请检查账号、工作区和附件。');
      return native;
    },
    prepareParameters(
      action: AgentAdapterOperation,
      input: Record<string, unknown>,
      native: AgentAdapterNativeRuntime | undefined,
      hostSession?: AgentAdapterSessionScope,
    ) {
      const saved = hostSession?.hostOptions?.executionPreferences;
      if (
        action !== 'startTurn' ||
        saved?.configurationSource !== 'native_tool' ||
        (!(native?.acp?.readConfiguration && native?.acp.setConfiguration) &&
          !(options.configureStdio && native?.authorizeTurn))
      ) {
        return input;
      }
      return {
        ...input,
        preferences: { model: saved.model, effort: hostSession?.hostOptions?.reasoningEffortOverride ?? saved.effort },
      };
    },
  };
}
