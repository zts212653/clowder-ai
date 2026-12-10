import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import {
  agentProfileKey,
  refuseAgentLaunch as rejected,
} from '../../domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { hasCodexAppServerBinding } from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../domains/plugin/declared/agent-adapter-session-provider.js';
import type { WindowsProviderHostScope } from '../../utils/windows-provider-host.js';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../account-resolver.js';
import { isCatAvailable } from '../cat-config-loader.js';
import { applyCodexAccountRequirements, finalizeCodexAccountEnvironment } from '../codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../codex-account-launch.js';
import { readCodexLaunchProjection } from '../codex-launch-config.js';
import { assertNoWindowsCodexManagedPolicies } from '../codex-managed-support.js';

export function planCodexV2OAuthSettings(credentialHome: string, cwd: string, workspaceId: string) {
  assertNoWindowsCodexManagedPolicies(credentialHome);
  const { config, requirements, hasConfiguredMcp } = readCodexLaunchProjection(credentialHome, cwd, [], {
    nativeHome: credentialHome,
  });
  // --config mcp_servers={} merges into the loaded tables on Codex 0.173.0.
  if (hasConfiguredMcp) rejected('managed OAuth App Server requires empty MCP configuration layers');
  const selectedConfig = applyCodexAccountRequirements(config, requirements);
  const modelProvider = selectedConfig.model_provider ?? 'openai';
  if (modelProvider !== 'openai' && modelProvider !== 'openai_https') rejected('managed OAuth provider is unavailable');
  const settings = {
    model_provider: modelProvider,
    forced_login_method: 'chatgpt',
    cli_auth_credentials_store: 'file',
    forced_chatgpt_workspace_id: workspaceId,
  };
  return {
    args: ['app-server', '--stdio'],
    recipe: { kind: 'managedOAuth', settings },
    provider: modelProvider,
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
  const key = agentProfileKey([
    job.execution.userId,
    job.execution.threadId,
    launch.catId,
    launch.durableSessionId,
    accountRevision,
    current.accountOwnerRoot,
    cwd,
    provider,
  ]);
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
