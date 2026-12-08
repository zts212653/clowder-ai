import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import {
  applyCodexAccountRequirements,
  finalizeCodexAccountEnvironment,
} from '../../../../../config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import { assertNoWindowsCodexManagedPolicies } from '../../../../../config/codex-managed-support.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { sessionImplementationKey } from '../../../../cats/services/agents/session-contract/implementation-registry.js';
import { refuseAgentLaunch as rejected } from '../../agent-adapter/agent-launch-gatekeeper.js';
import { createAgentSessionBindings } from '../../agent-adapter/agent-session-bindings.js';
import {
  matchesRuntimeOfficialAgentProvider,
  resolveRuntimeMemberSessionRef,
} from '../../agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';

export const codexV2OAuthRoleRef = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
export const codexV2OAuthNativeId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const codexV2OAuthBindings = createAgentSessionBindings('codex-v2-oauth-bindings', codexV2OAuthNativeId);

export function hasCodexAppServerBinding(member: Parameters<typeof resolveRuntimeMemberSessionRef>[0]) {
  const ref = resolveRuntimeMemberSessionRef(member);
  return ref !== undefined && matchesRuntimeOfficialAgentProvider(sessionImplementationKey(ref), codexV2OAuthRoleRef);
}

export function planCodexV2OAuthSettings(credentialHome: string, cwd: string, workspaceId: string) {
  assertNoWindowsCodexManagedPolicies(credentialHome);
  const { config, requirements, hasConfiguredMcp } = readCodexLaunchProjection(credentialHome, cwd, [], {
    nativeHome: credentialHome,
  });
  // --config mcp_servers={} merges into the loaded tables on Codex 0.173.0.
  if (hasConfiguredMcp) rejected('managed OAuth App Server requires empty MCP configuration layers');
  const selectedConfig = applyCodexAccountRequirements(config, requirements);
  const provider = selectedConfig.model_provider ?? 'openai';
  if (provider !== 'openai' && provider !== 'openai_https') rejected('managed OAuth provider is unavailable');
  const settings = {
    model_provider: provider,
    forced_login_method: 'chatgpt',
    cli_auth_credentials_store: 'file',
    forced_chatgpt_workspace_id: workspaceId,
  };
  return {
    args: ['app-server', '--stdio'],
    recipe: { kind: 'managedOAuth', settings },
    provider,
    allowServedModelTrace:
      selectedConfig.openai_base_url === undefined &&
      (selectedConfig.chatgpt_base_url === undefined ||
        selectedConfig.chatgpt_base_url === 'https://chatgpt.com/backend-api/'),
  };
}

export async function readCodexV2OAuthScope(
  context: AgentAdapterV2HostContext | undefined,
  model: unknown,
  job: WindowsProviderHostScope,
) {
  const launch = context?.nativeLaunch;
  const account = context?.executionAccount;
  const captured = launch?.descriptor;
  if (
    captured?.authMode !== 'oauth' ||
    !captured.managed ||
    !captured.identity ||
    account?.authType !== 'oauth' ||
    account.accountRef !== captured.accountRef ||
    account.accountRevision !== captured.accountRevision ||
    !launch?.durableSessionId ||
    !launch.projectRoot ||
    !isAbsolute(launch.projectRoot) ||
    !launch.workingDirectory ||
    !isAbsolute(launch.workingDirectory) ||
    launch.workingDirectory !== context?.cwd ||
    launch.unsupportedFeatures ||
    context.toolExecutionPolicy ||
    job.execution.invocationId !== context.invocationId ||
    job.execution.catId !== launch.catId ||
    !job.execution.userId ||
    !job.execution.threadId
  )
    rejected('managed OAuth execution coordinates are unavailable');
  const role = catRegistry.tryGet(launch.catId)?.config;
  if (
    !role ||
    !hasCodexAppServerBinding(role) ||
    role.clientId !== 'openai' ||
    role.carrier !== 'app_server' ||
    role.configurationSource !== 'managed_account' ||
    (role.accountBindingMode !== 'override' && role.accountBindingMode !== 'follow') ||
    role.accountRef !== captured.accountRef ||
    role.mcpSupport !== false ||
    !isCatAvailable(launch.catId)
  )
    rejected('managed OAuth role is unavailable or requests unsupported tools');
  const cwd = await realpath(launch.workingDirectory);
  const profile = resolveByAccountRef(launch.projectRoot, captured.accountRef);
  if (
    profile?.client !== 'openai' ||
    profile.authType !== 'oauth' ||
    !profile.codex ||
    profile.syntheticNative ||
    profile.baseUrl ||
    profile.apiKey ||
    validateRuntimeProviderBinding('openai', profile, typeof model === 'string' ? model : undefined)
  )
    rejected('managed OAuth account is unavailable');
  const current = resolveCodexAccountLaunch(profile, { cwd });
  if (current.accountRevision !== captured.accountRevision || current.accountOwnerRoot !== captured.accountOwnerRoot)
    rejected('managed OAuth account changed');
  const { credentialHome, accountRevision } = current;
  const { args, recipe, provider, allowServedModelTrace } = planCodexV2OAuthSettings(
    credentialHome,
    cwd,
    captured.identity.workspaceId,
  );
  const system = [
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'PATH',
    'ProgramData',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
  ];
  const privateHome = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR'];
  const env = finalizeCodexAccountEnvironment(current, {
    cwd,
    args,
    rpcConfig: recipe.settings,
    env: {
      ...Object.fromEntries(system.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : []))),
      ...Object.fromEntries(privateHome.map((name) => [name, credentialHome])),
    },
  });
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        job.execution.userId,
        job.execution.threadId,
        launch.catId,
        launch.durableSessionId,
        accountRevision,
        current.accountOwnerRoot,
        cwd,
        provider,
      ]),
    )
    .digest('hex');
  const childEnv = Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === null ? [] : [[name, value]])),
  );
  return {
    cwd,
    args,
    recipe,
    env: childEnv,
    key,
    allowServedModelTrace,
    beforeProviderLaunch: launch.beforeProviderLaunch,
  };
}
