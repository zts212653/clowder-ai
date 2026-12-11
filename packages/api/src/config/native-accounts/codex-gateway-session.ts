import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterFileResource } from '@clowder-ai/agent-contract';
import type { ResolveAgentAdapterV2Transport } from '../../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { createAgentFilePorts } from '../../domains/plugin/declared/agent-adapter/agent-file-resources.js';
import type { createAgentGeneratedImagePort } from '../../domains/plugin/declared/agent-adapter/agent-generated-image-port.js';
import {
  agentProfileKey,
  openAgentNativeProfile,
  refuseAgentLaunch as rejected,
} from '../../domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import {
  createAgentOpeningProcess,
  finishAgentOpening,
  openDeclaredAgentConnection,
  type RetainedAgentSessions,
} from '../../domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import { hasCodexAppServerBinding } from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../domains/plugin/declared/agent-adapter-session-provider.js';
import {
  codexAccountProxyEnvironment,
  sameCodexAccountProxyEnvironment,
} from '../../utils/codex-network-environment.js';
import { windowsProviderHostScopeFor } from '../../utils/windows-provider-host.js';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../account-resolver.js';
import { isCatAvailable } from '../cat-config-loader.js';
import { codexApiSharesConversationState, resolveCodexAccountLaunch } from '../codex-account-launch.js';
import {
  codexGatewayCredentialVersion,
  codexGatewayLegacyProfile,
  codexGatewayProfileIdentity,
  codexGatewayProfileInput,
} from '../codex-execution-account.js';

type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type DeclaredConnection = Parameters<typeof openDeclaredAgentConnection>[0] & {
  files?: readonly AgentAdapterFileResource[];
};

/** Host-only. The normal transport and native import use the same saved role and gateway checks. */
export function resolveCodexV2Gateway(context: AgentAdapterV2HostContext | undefined, model: unknown) {
  const launch = context?.nativeLaunch;
  const account = context?.executionAccount;
  if (
    !launch?.descriptor ||
    !account ||
    context?.toolExecutionPolicy ||
    launch.unsupportedFeatures ||
    !launch.durableSessionId ||
    !launch.projectRoot ||
    !isAbsolute(launch.projectRoot) ||
    !launch.workingDirectory ||
    !isAbsolute(launch.workingDirectory) ||
    context?.cwd !== launch.workingDirectory ||
    account.authType !== 'api_key' ||
    launch.descriptor.authMode !== 'api_key' ||
    launch.descriptor.managed ||
    account.accountRef !== launch.descriptor.accountRef ||
    account.accountRevision !== launch.descriptor.accountRevision
  )
    rejected('role or frozen execution coordinates unavailable');
  const role = catRegistry.tryGet(launch.catId)?.config;
  if (
    !role ||
    !hasCodexAppServerBinding(role) ||
    role.configurationSource !== 'managed_account' ||
    role.accountBindingMode !== 'override' ||
    role.accountRef !== account.accountRef ||
    !isCatAvailable(launch.catId)
  )
    rejected('saved role has no active Codex App Server binding');
  const profile = resolveByAccountRef(launch.projectRoot, account.accountRef);
  if (
    !profile ||
    profile.client !== 'openai' ||
    profile.authType !== 'api_key' ||
    profile.syntheticNative ||
    !profile.apiKey ||
    !profile.baseUrl ||
    !URL.canParse(profile.baseUrl) ||
    validateRuntimeProviderBinding('openai', profile, typeof model === 'string' ? model : undefined)
  )
    rejected('custom gateway unavailable');
  const url = new URL(profile.baseUrl);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  const credentialVersion = codexGatewayCredentialVersion(profile.baseUrl, profile.apiKey);
  const current = resolveCodexAccountLaunch(profile, { cwd: launch.workingDirectory });
  if (
    (!loopback && url.protocol !== 'https:') ||
    url.hostname === 'api.openai.com' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    codexApiSharesConversationState(profile.authType, profile.baseUrl) ||
    credentialVersion !== launch.credentialVersion ||
    current.accountRevision !== account.accountRevision ||
    current.accountOwnerRoot !== launch.descriptor.accountOwnerRoot
  )
    rejected('custom gateway binding changed or is unsupported');
  return {
    catId: launch.catId,
    durableSessionId: launch.durableSessionId,
    accountRevision: account.accountRevision,
    apiKey: profile.apiKey,
    baseUrl: profile.baseUrl,
    proxyEnv: codexAccountProxyEnvironment(profile.envVars, loopback),
    loopback,
    credentialVersion,
    legacyDescriptor: current,
    workingDirectory: launch.workingDirectory,
    beforeProviderLaunch: launch.beforeProviderLaunch,
  };
}

type GatewayBoundSession = {
  instructions: string;
  scopeKey: string;
  gatewayProxyEnv?: Readonly<Record<string, string>>;
  generatedImageHome?: Parameters<typeof createAgentGeneratedImagePort>[0];
};

export async function openCodexGatewaySession(
  invokeModule: ModuleInvoke,
  admitted: RetainedAgentSessions<GatewayBoundSession>,
  sessionId: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  declared: DeclaredConnection | undefined,
) {
  const gateway = resolveCodexV2Gateway(context, params.model);
  const imported = context?.nativeLaunch?.codexImportedHistory;
  if (imported) {
    if (context?.action !== 'openSession' || imported.nativeSessionId !== context.requestedNativeSessionId)
      rejected('import does not match the exact resume request');
    if (!imported.published)
      return {
        ok: false,
        code: 'resume_unavailable',
        reason: 'This Codex history has not been imported for this adapter',
      };
  }
  const scope = windowsProviderHostScopeFor(sessionId);
  if (!scope || scope.execution.catId !== gateway.catId || typeof params.instructions !== 'string')
    rejected('Windows invocation Job unavailable');
  const cwd = await realpath(gateway.workingDirectory);
  const identity = codexGatewayProfileIdentity(cwd, gateway);
  const scopeKey = agentProfileKey(identity);
  const instructions = params.instructions;
  if (!declared) rejected('declared App Server connection is unavailable');
  const home = await openAgentNativeProfile(identity, codexGatewayLegacyProfile);
  const assertCurrent = async () => {
    if (windowsProviderHostScopeFor(sessionId) !== scope) rejected('native process execution changed');
    await context?.nativeLaunch?.assertSessionBindingCurrent?.();
  };
  const { stageProfileFile } = createAgentFilePorts(
    declared.files?.filter((file) => file.access === 'stage' && file.immutable) ?? [],
    { profile: home },
    assertCurrent,
  );
  let staged = false;
  let generatedImageHome: GatewayBoundSession['generatedImageHome'];
  const waitForActiveWriter =
    context?.action === 'openSession' &&
    Boolean(context.requestedNativeSessionId) &&
    !imported &&
    !context.nativeLaunch?.watcher &&
    !context.nativeLaunch?.live &&
    !context.nativeLaunch?.memoryCuration;
  const opening = createAgentOpeningProcess({
    signal,
    mayReplace:
      imported && context?.action === 'openSession' && context.requestedNativeSessionId
        ? () => windowsProviderHostScopeFor(sessionId) === scope && !admitted.has(sessionId)
        : undefined,
    async launch(lifetime) {
      if (!staged) rejected('native process profile configuration was not prepared');
      if ((await realpath(gateway.workingDirectory)) !== cwd) rejected('physical workspace changed');
      const current = resolveCodexV2Gateway(context, params.model);
      if (
        agentProfileKey(codexGatewayProfileIdentity(cwd, current)) !== scopeKey ||
        !sameCodexAccountProxyEnvironment(gateway.proxyEnv, current.proxyEnv)
      )
        rejected('selected account proxy configuration changed');
      await assertCurrent();
      generatedImageHome = { root: home, plan: declared.plan };
      const process = await openDeclaredAgentConnection(declared, {
        invocationId: sessionId,
        cwd,
        home,
        args: [],
        recipe: { kind: 'gateway' },
        signal: lifetime,
        env: {
          CODEX_HOME: home,
          CODEX_SQLITE_HOME: home,
          CLOWDER_CODEX_V2_GATEWAY_KEY: current.apiKey,
          ...current.proxyEnv,
        },
        onFailure: (detail) => admitted.get(sessionId)?.onFailure?.(detail),
        assertCurrent,
      });
      return process;
    },
  });
  const result = await finishAgentOpening(opening, () =>
    invokeModule(
      'openSession',
      {
        ...params,
        cwd,
        waitForActiveWriter,
        processPlanId: declared.plan.id,
        gatewayProfile: codexGatewayProfileInput(cwd, gateway, Boolean(imported)),
      },
      signal,
      {
        ...opening.ports,
        async stageProfileFile(file, signal) {
          await stageProfileFile!(file, signal);
          staged = true;
        },
      },
    ),
  );
  if (result.ok) {
    admitted.set(sessionId, {
      instructions,
      scopeKey,
      gatewayProxyEnv: gateway.proxyEnv,
      nativeId: result.binding.nativeSessionId,
      generatedImageHome,
    });
  }
  return result;
}
