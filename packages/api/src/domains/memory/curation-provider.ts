import { isDeepStrictEqual } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import {
  extractUserEnvTemplates,
  hasSupportedEnvTemplate,
  resolveEnvMap,
} from '../../config/account-environment-templates.js';
import { validateRuntimeProviderBinding } from '../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../config/cat-account-binding.js';
import { isCatAvailable } from '../../config/cat-config-loader.js';
import { getCatModel } from '../../config/cat-models.js';
import { resolveCatRuntimeAccount } from '../../config/cat-runtime-account.js';
import { resolveCodexAccountLaunch } from '../../config/codex-account-launch.js';
import { captureCodexLaunchPolicy } from '../../config/codex-cli.js';
import { codexExecutionAccountSnapshot, codexGatewayCredentialVersion } from '../../config/codex-execution-account.js';
import { readCurationPreference } from '../../config/user-preferences-curation.js';
import { readUserPreferencesStrict } from '../../config/user-preferences-store.js';
import { captureMemberExecutionPreferences } from '../cats/services/agents/invocation/native-session/member-execution-preferences.js';
import type { AgentRegistry } from '../cats/services/agents/registry/AgentRegistry.js';
import { sessionImplementationKey } from '../cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../cats/services/agents/session-contract/registered-session-agent-service.js';
import type { AgentServiceOptions } from '../cats/services/types.js';
import { resolveRuntimeMemberSessionRef } from '../plugin/declared/agent-adapter-official-clients.js';
import type { DetachedMemberRunProfile } from '../plugin/member-sessions/detached/detached-runs.js';
import { lunaReadOnlyToolPolicy, runLunaNative } from './curation/LunaNativeRun.js';
import { invokeLunaPlugin, type LunaPluginExecution } from './curation/LunaPluginExecution.js';
import type { CurationProvider } from './LunaCurationClient.js';
import { LUNA_CURATION_PROMPT_VERSION } from './luna-curation-prompt.js';

export function resolveRuntimeCurationProvider(
  projectRoot: string,
  catId: string,
  agents: AgentRegistry,
  background?: LunaPluginExecution,
  readOpeningCapsule?: CurationProvider['readOpeningCapsule'],
): CurationProvider {
  return resolveDetachedNativeProvider(projectRoot, catId, agents, background, readOpeningCapsule, async () => {
    const preference = readCurationPreference(projectRoot, process.env, readUserPreferencesStrict);
    if (!preference.enabled || preference.curatorCatId !== catId) throw new Error('curation_member_binding_changed');
  });
}

function resolveDetachedNativeProvider(
  projectRoot: string,
  catId: string,
  agents: AgentRegistry,
  background: LunaPluginExecution | undefined,
  readOpeningCapsule: CurationProvider['readOpeningCapsule'],
  assertAuthority: () => Promise<void>,
): CurationProvider {
  const { registered, service } = registeredCurator(catId, agents);
  if (!background) throw new Error('curation_background_session_unavailable');
  const binding = resolveCurationBinding(projectRoot, catId, true);
  const frozenRole = structuredClone(binding.catConfig);
  const assertBindingCurrent = async () => {
    await assertAuthority();
    if (
      !isCatAvailable(catId) ||
      !isDeepStrictEqual(catRegistry.tryGet(catId)?.config, frozenRole) ||
      agents.get(catId) !== registered
    )
      throw new Error('curation_member_binding_changed');
    service.implementationSnapshot?.();
    const current = resolveCurationBinding(projectRoot, catId, true);
    if (!isDeepStrictEqual(current.options, binding.options) || current.model !== binding.model)
      throw new Error('curation_account_binding_changed');
  };
  return {
    ...binding,
    catConfig: frozenRole,
    readOpeningCapsule,
    service: {
      invoke: (prompt, opts) =>
        invokeLunaPlugin(background, frozenRole.id, service, prompt, opts ?? {}, assertBindingCurrent),
    },
  };
}

/** Adapter for the existing approved read-only transport. The package owns selection and prompts. */
export function createScheduledMemberProvider(options: {
  readonly projectRoot: string;
  readonly agents: AgentRegistry;
  readonly executions: LunaPluginExecution['executions'];
}): Omit<DetachedMemberRunProfile, 'schedules'> {
  const { projectRoot, agents, executions } = options;
  return {
    async describe(catId) {
      return {
        modelLabel: catRegistry.tryGet(catId)?.config.displayName ?? catId,
        available: canSelectLunaCurator(projectRoot, catId, agents),
      };
    },
    resolve(ownerUserId, { threadId, catId }, assertCurrent) {
      const provider = resolveDetachedNativeProvider(
        projectRoot,
        catId,
        agents,
        { purpose: 'summarize', ownerUserId, sourceThreadId: threadId, executions },
        undefined,
        assertCurrent,
      );
      const account = provider.accountIdentity ?? provider.options?.codexAccountLaunch?.accountRevision ?? 'legacy';
      return {
        identity: [catId, provider.model, account, LUNA_CURATION_PROMPT_VERSION, projectRoot].join(':'),
        modelId: provider.model,
        async run({ openingContext, ...draft }, signal) {
          const { text, success, modelId, sessionId, usage } = await runLunaNative({
            ...draft,
            provider: { ...provider, readOpeningCapsule: async () => openingContext ?? null },
            userId: ownerUserId,
            workingDirectory: projectRoot,
            signal,
          });
          return {
            text,
            success,
            modelId,
            ...(sessionId ? { sessionId } : {}),
            ...(usage
              ? {
                  usage: {
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                    totalTokens: usage.totalTokens,
                    cacheReadTokens: usage.cacheReadTokens,
                  },
                }
              : {}),
          };
        },
      };
    },
  };
}

function registeredCurator(catId: string, agents: AgentRegistry) {
  const config = catRegistry.tryGet(catId)?.config;
  const ref = config && resolveRuntimeMemberSessionRef(config);
  if (config?.clientId !== 'openai' || !ref || !('pluginId' in ref))
    throw new Error('curation_plugin_binding_required');
  if (!isCatAvailable(catId)) throw new Error('curation_member_unavailable');
  const registered = agents.get(catId);
  if (
    !(registered instanceof RegisteredSessionAgentService) ||
    registered.implementationKey !== sessionImplementationKey(ref)
  )
    throw new Error('curation_plugin_binding_required');
  const service = registered.forInvocation();
  service.implementationSnapshot?.();
  if (service.memoryCuration !== true) {
    if (service.supportsToolExecutionPolicy?.(lunaReadOnlyToolPolicy) !== true)
      throw new Error('curation_read_only_agent_unavailable');
    throw new Error('curation_background_session_unavailable');
  }
  if (!service.windowsProviderHosts) throw new Error('curation_background_session_unavailable');
  return { registered, service };
}

export function canSelectLunaCurator(projectRoot: string, catId: string, agents: AgentRegistry): boolean {
  try {
    if (!isCatAvailable(catId)) return false;
    registeredCurator(catId, agents);
    resolveCurationBinding(projectRoot, catId, true);
    return true;
  } catch {
    return false;
  }
}

/** Same member account/model resolution as ordinary native invocations; no new account layer. */
export function resolveCurationBinding(projectRoot: string, catId: string, forPlugin = false) {
  const config = catRegistry.tryGet(catId)?.config;
  if (!config || config.clientId !== 'openai') throw new Error(`Curator ${catId} needs an OpenAI native member`);
  const model = getCatModel(catId);
  const account = resolveCatRuntimeAccount(projectRoot, catId, 'openai', config);
  if (!account && !usesNativeToolConfiguration(config)) throw new Error(`Curator ${catId} account is unavailable`);
  const callbackEnv: Record<string, string> = {
    CAT_CAFE_OPENAI_MODEL_OVERRIDE: model,
  };
  const options: AgentServiceOptions = {
    codexLaunchPolicy: forPlugin
      ? { ...captureCodexLaunchPolicy(), sandboxMode: 'read-only', approvalPolicy: 'never' }
      : captureCodexLaunchPolicy(),
    ...(forPlugin ? { executionAccountProjectRoot: projectRoot } : {}),
    callbackEnv,
    executionPreferences: captureMemberExecutionPreferences(catId, config, model),
  };
  if (account) {
    const incompatibility = validateRuntimeProviderBinding('openai', account, model);
    if (incompatibility) throw new Error(incompatibility);
    if (account.authType === 'api_key' && !account.apiKey) throw new Error('Curator account has no API key');
    callbackEnv.CODEX_AUTH_MODE = account.authType;
    if (account.authType === 'api_key')
      Object.assign(
        callbackEnv,
        resolveEnvMap(
          'openai',
          undefined,
          { apiKey: account.apiKey, baseUrl: account.baseUrl, baseModel: model },
          extractUserEnvTemplates(account.envVars ?? {}),
        ),
      );
    options.accountEnv = Object.fromEntries(
      Object.entries(account.envVars ?? {}).filter(
        ([key, value]) =>
          /^[A-Z_][A-Za-z0-9_]*$/.test(key) && !key.startsWith('CAT_CAFE_') && !hasSupportedEnvTemplate(value),
      ),
    );
    options.codexAccountLaunch = resolveCodexAccountLaunch(account, { cwd: projectRoot });
    if (forPlugin) {
      options.executionAccount = codexExecutionAccountSnapshot(account, options.codexAccountLaunch);
      if (account.baseUrl && account.apiKey)
        options.codexGatewayCredentialVersion = codexGatewayCredentialVersion(account.baseUrl, account.apiKey);
    }
  }
  return {
    catConfig: config,
    catId,
    model,
    accountIdentity: options.codexAccountLaunch?.accountRevision ?? account?.id ?? 'native_tool',
    options,
  };
}
