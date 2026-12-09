/* The scheduled read-only member provider the memory plugin needs for its declared member runs.
 * Extracted from the retired agent-adapter-native watcher launch module by the Agent adapter
 * cutover, so the memory curation source keeps a Host-side provider without resurrecting the
 * watcher planning path that cutover removed. */
import { createHash } from 'node:crypto';
import { type CatId, catRegistry } from '@cat-cafe/shared';
import { renderFrozenL0Input } from '@cat-cafe/shared/l0-input';
import {
  extractUserEnvTemplates,
  hasSupportedEnvTemplate,
  resolveEnvMap,
} from '../../../../config/account-environment-templates.js';
import { validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../../../config/cat-account-binding.js';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../config/cat-models.js';
import { resolveCatRuntimeAccount } from '../../../../config/cat-runtime-account.js';
import { resolveCodexAccountLaunch } from '../../../../config/codex-account-launch.js';
import { captureCodexLaunchPolicy } from '../../../../config/codex-cli.js';
import {
  codexExecutionAccountSnapshot,
  codexGatewayCredentialVersion,
} from '../../../../config/codex-execution-account.js';
import { captureMemberExecutionPreferences } from '../../../cats/services/agents/invocation/native-session/member-execution-preferences.js';
import type { AgentRegistry } from '../../../cats/services/agents/registry/AgentRegistry.js';
import { sessionImplementationKey } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../../cats/services/agents/session-contract/registered-session-agent-service.js';
import type { AgentService, AgentServiceOptions, ToolExecutionPolicy } from '../../../cats/services/types.js';
import { resolveRuntimeMemberSessionRef } from '../../declared/agent-adapter-official-clients.js';
import {
  createScheduledReadOnlyMemberProvider,
  type DetachedProviderExecution,
  invokeDetachedProvider,
} from './detached-provider-execution.js';

export const codexBackgroundToolPolicy: ToolExecutionPolicy = { mode: 'read_only', replayDeniedToolNames: [] };

export type CodexBackgroundExecution = Omit<DetachedProviderExecution, 'executionKind'> & {
  readonly purpose: NonNullable<AgentServiceOptions['memoryCuration']>;
  readonly sourceThreadId: string;
};

/** Adapt the existing Codex app-server read-only launch profile. */
export async function* invokeCodexBackground(
  execution: CodexBackgroundExecution,
  catId: CatId,
  service: AgentService,
  prompt: string,
  options: AgentServiceOptions,
  assertBindingCurrent: () => Promise<void>,
) {
  const { ownerUserId, sourceThreadId, purpose } = execution;
  if (
    !ownerUserId ||
    !sourceThreadId ||
    options.callbackEnv?.CAT_CAFE_USER_ID !== ownerUserId ||
    options.toolExecutionPolicy?.mode !== 'read_only'
  )
    throw new Error('curation_owner_or_policy_mismatch');
  options.signal?.throwIfAborted();
  await assertBindingCurrent();
  const snapshot = await service.captureInvocationOptions?.({
    signal: options.signal,
    memoryCuration: purpose,
    toolExecutionPolicy: codexBackgroundToolPolicy,
    workingDirectory: options.workingDirectory,
    accountRef: options.executionAccount?.accountRef,
    accountEnv: options.accountEnv,
    mcpSupport: false,
  });
  const chain = createHash('sha256')
    .update(JSON.stringify([ownerUserId, catId, purpose, sourceThreadId]))
    .digest('hex');
  yield* invokeDetachedProvider(
    { ...execution, executionKind: 'memory_curation' },
    catId,
    service,
    prompt,
    {
      ...options,
      toolExecutionPolicy: codexBackgroundToolPolicy,
      codexOrdinaryNativeProfile: snapshot?.codexOrdinaryNativeProfile,
      systemPrompt: options.frozenL0Input
        ? [renderFrozenL0Input(options.frozenL0Input), options.systemPrompt].filter(Boolean).join('\n\n')
        : options.systemPrompt,
      memoryCuration: purpose,
      hostSessionId: 'memory:' + chain,
    },
    assertBindingCurrent,
  );
}

export function createScheduledCodexBackgroundProvider(options: {
  readonly projectRoot: string;
  readonly agents: AgentRegistry;
  readonly auditThreadId: (ownerUserId: string) => string;
  readonly executions: DetachedProviderExecution['executions'];
  readonly createJob?: DetachedProviderExecution['createJob'];
}) {
  const { projectRoot, agents, auditThreadId, executions, createJob } = options;
  return createScheduledReadOnlyMemberProvider({
    projectRoot,
    resolveBinding(catId) {
      const { registered, service } = registeredCodexBackgroundMember(catId, agents);
      const binding = resolveCodexBackgroundBinding(projectRoot, catId);
      return {
        catConfig: binding.catConfig,
        service,
        identity: 'codex-read-only:' + JSON.stringify([catId, binding.model, binding.accountIdentity, projectRoot]),
        modelId: binding.model,
        options: binding.options,
        assertCurrent() {
          const config = catRegistry.tryGet(catId)?.config;
          const ref = config && resolveRuntimeMemberSessionRef(config);
          if (
            config !== binding.catConfig ||
            !isCatAvailable(catId) ||
            agents.get(catId) !== registered ||
            !ref ||
            sessionImplementationKey(ref) !== registered.implementationKey
          )
            throw new Error('detached_member_binding_changed');
          service.implementationSnapshot?.();
          const current = resolveCodexBackgroundBinding(projectRoot, catId);
          if (
            current.model !== binding.model ||
            current.accountIdentity !== binding.accountIdentity ||
            current.options.codexGatewayCredentialVersion !== binding.options.codexGatewayCredentialVersion
          )
            throw new Error('detached_account_binding_changed');
        },
      };
    },
    invoke({ ownerUserId, sourceThreadId }, catId, service, prompt, options, assertCurrent) {
      return invokeCodexBackground(
        {
          purpose: 'summarize',
          ownerUserId,
          sourceThreadId,
          auditThreadId: auditThreadId(ownerUserId),
          executions,
          createJob,
        },
        catId,
        service,
        prompt,
        options,
        assertCurrent,
      );
    },
  });
}

function registeredCodexBackgroundMember(catId: string, agents: AgentRegistry) {
  const config = catRegistry.tryGet(catId)?.config;
  const ref = config && resolveRuntimeMemberSessionRef(config);
  // host-agent-id-exception: #2286 expires 2027-03-31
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
  if (service.memoryCuration !== true || !service.windowsProviderHosts)
    throw new Error('detached_read_only_carrier_unavailable');
  return { registered, service };
}

/** Same member account/model resolution as ordinary native invocations; no new account layer. */
function resolveCodexBackgroundBinding(projectRoot: string, catId: string) {
  const config = catRegistry.tryGet(catId)?.config;
  // host-agent-id-exception: #2286 expires 2027-03-31
  if (!config || config.clientId !== 'openai') throw new Error(`Member ${catId} needs an OpenAI native member`);
  const model = getCatModel(catId);
  const account = resolveCatRuntimeAccount(projectRoot, catId, 'openai', config);
  if (!account && !usesNativeToolConfiguration(config)) throw new Error(`Member ${catId} account is unavailable`);
  const callbackEnv: Record<string, string> = {
    CAT_CAFE_OPENAI_MODEL_OVERRIDE: model,
  };
  const options: AgentServiceOptions = {
    codexLaunchPolicy: { ...captureCodexLaunchPolicy(), sandboxMode: 'read-only', approvalPolicy: 'never' },
    executionAccountProjectRoot: projectRoot,
    callbackEnv,
    toolExecutionPolicy: codexBackgroundToolPolicy,
    executionPreferences: captureMemberExecutionPreferences(catId, config, model),
  };
  if (account) {
    const incompatibility = validateRuntimeProviderBinding('openai', account, model);
    if (incompatibility) throw new Error(incompatibility);
    if (account.authType === 'api_key' && !account.apiKey) throw new Error('Selected Codex account has no API key');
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
    options.executionAccount = codexExecutionAccountSnapshot(account, options.codexAccountLaunch);
    if (account.baseUrl && account.apiKey)
      options.codexGatewayCredentialVersion = codexGatewayCredentialVersion(account.baseUrl, account.apiKey);
  }
  return {
    catConfig: config,
    catId,
    model,
    accountIdentity: options.codexAccountLaunch?.accountRevision ?? account?.id ?? 'native_tool',
    options,
  };
}
