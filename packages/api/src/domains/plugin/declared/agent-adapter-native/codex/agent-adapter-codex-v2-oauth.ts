import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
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
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { sessionImplementationKey } from '../../../../cats/services/agents/session-contract/implementation-registry.js';
import {
  matchesRuntimeOfficialAgentProvider,
  resolveRuntimeMemberSessionRef,
} from '../../agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';
import {
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
} from '../../agent-adapter/agent-adapter-platform-process.js';
import { codexV2LaunchRejected as rejected } from './agent-adapter-codex-v2-process.js';

export const codexV2OAuthRoleRef = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
export const codexV2OAuthNativeId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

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
  const args = [
    'app-server',
    '--stdio',
    ...[
      `model_provider=${JSON.stringify(provider)}`,
      'forced_login_method="chatgpt"',
      'cli_auth_credentials_store="file"',
      `forced_chatgpt_workspace_id=${JSON.stringify(workspaceId)}`,
      'approval_policy="never"',
      'sandbox_mode="read-only"',
      'web_search="disabled"',
      'check_for_update_on_startup=false',
      'mcp_servers={}',
      'features.shell_tool=false',
      'features.unified_exec=false',
      'features.hooks=false',
      'features.plugins=false',
      'features.apps=false',
    ].flatMap((value) => ['--config', value]),
  ];
  return {
    args,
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
  const { args, provider, allowServedModelTrace } = planCodexV2OAuthSettings(
    credentialHome,
    cwd,
    captured.identity.workspaceId,
  );
  const { SystemRoot, WINDIR, ComSpec, PATHEXT, PATH, ProgramData, HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY } =
    process.env;
  const env = finalizeCodexAccountEnvironment(current, {
    cwd,
    args,
    env: {
      ...(SystemRoot ? { SystemRoot } : {}),
      ...(WINDIR ? { WINDIR } : {}),
      ...(ComSpec ? { ComSpec } : {}),
      ...(PATHEXT ? { PATHEXT } : {}),
      ...(PATH ? { PATH } : {}),
      ...(ProgramData ? { ProgramData } : {}),
      ...(HTTP_PROXY ? { HTTP_PROXY } : {}),
      ...(HTTPS_PROXY ? { HTTPS_PROXY } : {}),
      ...(ALL_PROXY ? { ALL_PROXY } : {}),
      ...(NO_PROXY ? { NO_PROXY } : {}),
      HOME: credentialHome,
      USERPROFILE: credentialHome,
      APPDATA: credentialHome,
      LOCALAPPDATA: credentialHome,
      TMP: credentialHome,
      TEMP: credentialHome,
      TMPDIR: credentialHome,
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
  return { cwd, args, env: childEnv, key, allowServedModelTrace, beforeProviderLaunch: launch.beforeProviderLaunch };
}

/** Receipt contains only Host coordinates hashed together with the native ID observed on the verified connection. */
export async function codexV2OAuthReceipt(scopeKey: string, nativeId: string, write: boolean): Promise<boolean> {
  if (!codexV2OAuthNativeId.test(nativeId)) return false;
  const root = join(await realpath(resolveCatCafeDataRoot()), 'codex-v2-oauth-bindings');
  const key = createHash('sha256')
    .update(JSON.stringify([scopeKey, nativeId]))
    .digest('hex');
  const file = join(root, key);
  const ensureSafe = async (path: string, directory: boolean) => {
    const stats = await lstat(path);
    if (
      !(directory ? stats.isDirectory() : stats.isFile() && stats.size === key.length) ||
      !pathsEqual(await realpath(path), path)
    )
      rejected('managed OAuth receipt path is unsafe');
  };
  if (write) {
    const created = await mkdir(root, { recursive: true, mode: 0o700 });
    await ensureSafe(root, true);
    if (created) hardenPrivateDirectory(root);
    if (!isPrivateDirectorySecure([root])) rejected('managed OAuth receipt ACL is unsafe');
    await writeFile(file, key, { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  try {
    await ensureSafe(root, true);
    if (!isPrivateDirectorySecure([root])) rejected('managed OAuth receipt ACL is unsafe');
    await ensureSafe(file, false);
    return (await readFile(file, 'utf8')) === key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
