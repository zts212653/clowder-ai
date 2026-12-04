import { catRegistry } from '@cat-cafe/shared';
import { validateRuntimeProviderBinding } from '../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../config/cat-account-binding.js';
import { isCatAvailable } from '../../config/cat-config-loader.js';
import { getCatModel } from '../../config/cat-models.js';
import { resolveCatRuntimeAccount } from '../../config/cat-runtime-account.js';
import { resolveCodexAccountLaunch } from '../../config/codex-account-launch.js';
import { captureCodexLaunchPolicy } from '../../config/codex-cli.js';
import { CodexAgentService } from '../cats/services/agents/providers/CodexAgentService.js';
import {
  extractUserEnvTemplates,
  hasSupportedEnvTemplate,
  resolveEnvMap,
} from '../cats/services/agents/providers/env-map.js';
import { captureMemberExecutionPreferences } from '../cats/services/agents/providers/member-execution-preferences.js';
import type { AgentRegistry } from '../cats/services/agents/registry/AgentRegistry.js';
import { sessionImplementationKey } from '../cats/services/agents/session-contract/implementation-registry.js';
import { parsePluginAgentRef } from '../cats/services/agents/session-contract/plugin-agent-provider.js';
import { RegisteredSessionAgentService } from '../cats/services/agents/session-contract/registered-session-agent-service.js';
import type { AgentServiceOptions } from '../cats/services/types.js';
import { lunaReadOnlyToolPolicy } from './curation/LunaNativeRun.js';
import type { CurationProvider } from './LunaCurationClient.js';

export function resolveRuntimeCurationProvider(
  projectRoot: string,
  catId: string,
  agents: AgentRegistry,
  readOpeningCapsule?: CurationProvider['readOpeningCapsule'],
): CurationProvider {
  if (process.platform !== 'win32') return resolveCurationProvider(projectRoot, catId, readOpeningCapsule);

  const config = catRegistry.tryGet(catId)?.config;
  const ref = parsePluginAgentRef(config?.agentProvider);
  if (config?.clientId !== 'openai' || !ref) throw new Error('curation_plugin_binding_required');
  if (!isCatAvailable(catId)) throw new Error('curation_member_unavailable');
  const registered = agents.get(catId);
  if (
    !(registered instanceof RegisteredSessionAgentService) ||
    registered.implementationKey !== sessionImplementationKey(ref)
  )
    throw new Error('curation_plugin_binding_required');
  const service = registered.forInvocation();
  service.implementationSnapshot?.();
  if (service.supportsToolExecutionPolicy?.(lunaReadOnlyToolPolicy) !== true)
    throw new Error('curation_read_only_agent_unavailable');
  // Both Luna callers are detached from member turns. They have no admitted Host session or Windows Job.
  throw new Error('curation_background_session_unavailable');
}

/** Same member account/model resolution as ordinary native invocations; no new account layer. */
export function resolveCurationProvider(
  projectRoot: string,
  catId: string,
  readOpeningCapsule?: import('../cats/services/agents/providers/l0-input-capture.js').OpeningCapsuleReader,
) {
  const config = catRegistry.tryGet(catId)?.config;
  if (!config || config.clientId !== 'openai') throw new Error(`Curator ${catId} needs an OpenAI native member`);
  const model = getCatModel(catId);
  const account = resolveCatRuntimeAccount(projectRoot, catId, 'openai', config);
  if (!account && !usesNativeToolConfiguration(config)) throw new Error(`Curator ${catId} account is unavailable`);
  const callbackEnv: Record<string, string> = {
    CAT_CAFE_OPENAI_MODEL_OVERRIDE: model,
  };
  const options: AgentServiceOptions = {
    codexLaunchPolicy: captureCodexLaunchPolicy(),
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
  }
  return {
    catConfig: config,
    catId,
    model,
    accountIdentity: options.codexAccountLaunch?.accountRevision ?? account?.id ?? 'native_tool',
    options,
    readOpeningCapsule,
    service: new CodexAgentService({ catId: config.id, model, carrierMode: 'exec_json' }),
  };
}
