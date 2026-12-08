import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { type CatConfig, catRegistry, type ExecutionAccountSnapshot } from '@cat-cafe/shared';
import {
  type RuntimeProviderProfile,
  resolveByAccountRef,
  validateRuntimeProviderBinding,
} from '../../../../../config/account-resolver.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { claudeExecutionAccountSnapshot } from '../../../../../config/claude-token-account.js';
import { PROVIDER_BASE_URLS } from '../../../../../config/provider-endpoint.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { sessionImplementationKey } from '../../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { claudeSessionTranscriptPath } from '../../../../cats/services/session/import/claude-transcript-path.js';
import {
  matchesRuntimeOfficialAgentProvider,
  resolveRuntimeMemberSessionRef,
} from '../../agent-adapter-official-clients.js';
import {
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
} from '../../agent-adapter/agent-adapter-platform-process.js';

export const claudeV2CanaryRoleRef = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';

export function hasClaudeSdkBinding(member: Parameters<typeof resolveRuntimeMemberSessionRef>[0]): boolean {
  const ref = resolveRuntimeMemberSessionRef(member);
  return ref !== undefined && matchesRuntimeOfficialAgentProvider(sessionImplementationKey(ref), claudeV2CanaryRoleRef);
}

const nativeId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type CanaryRole = Pick<
  CatConfig,
  | 'agentProvider'
  | 'clientId'
  | 'carrier'
  | 'configurationSource'
  | 'accountBindingMode'
  | 'accountRef'
  | 'mcpSupport'
  | 'executionApproval'
>;
type CurrentClaudeRole = { role?: CanaryRole; profile: RuntimeProviderProfile | null; available: boolean };

export interface ClaudeV2ProcessScope {
  readonly catId: string;
  readonly invocationId: string;
  readonly durableSessionId: string;
  readonly projectRoot: string;
  readonly cwd: string;
  readonly executionAccount: ExecutionAccountSnapshot;
  readonly model: string;
  readonly effort?: string;
  readonly resumeNativeSessionId?: string;
  readonly unsupportedFeatures: boolean;
}

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude Code SDK: ${reason}`);
}

function managedGatewayEnv(scope: ClaudeV2ProcessScope, profile: RuntimeProviderProfile | null) {
  const { executionAccount, model } = scope;
  if (
    executionAccount.authType !== 'api_key' ||
    !profile ||
    profile.id !== executionAccount.accountRef ||
    profile.client !== 'anthropic' ||
    profile.authType !== 'api_key' ||
    profile.syntheticNative ||
    !profile.apiKey ||
    claudeExecutionAccountSnapshot(profile).accountRevision !== executionAccount.accountRevision ||
    validateRuntimeProviderBinding('anthropic', profile, model)
  )
    rejected('API key account is unavailable or changed');
  const baseUrl = profile.baseUrl ?? PROVIDER_BASE_URLS.anthropic;
  const url = new URL(baseUrl);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  const official = url.hostname === 'api.anthropic.com';
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    (official && (url.port || !['/', '/v1', '/v1/'].includes(url.pathname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    rejected('API key endpoint is unavailable');
  return {
    ANTHROPIC_BASE_URL: official ? PROVIDER_BASE_URLS.anthropic : baseUrl.replace(/\/v1\/?$/, ''),
    ANTHROPIC_API_KEY: profile.apiKey,
    ...(loopback ? { NO_PROXY: '127.0.0.1,localhost,::1' } : {}),
  };
}

function assertClaudeV2Role(scope: ClaudeV2ProcessScope, { role, available }: CurrentClaudeRole) {
  const { durableSessionId, projectRoot, cwd, invocationId, model, effort, resumeNativeSessionId, executionAccount } =
    scope;
  if (
    scope.unsupportedFeatures ||
    !durableSessionId ||
    !invocationId ||
    !isAbsolute(projectRoot) ||
    !isAbsolute(cwd) ||
    !model ||
    model.startsWith('-') ||
    (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) ||
    (resumeNativeSessionId !== undefined && !nativeId.test(resumeNativeSessionId))
  )
    rejected('execution scope is unavailable');
  if (
    !available ||
    !role ||
    !hasClaudeSdkBinding(role) ||
    role.configurationSource !== 'managed_account' ||
    (role.accountBindingMode !== 'override' && role.accountBindingMode !== 'follow') ||
    role.accountRef !== executionAccount.accountRef ||
    role.mcpSupport !== false
  )
    rejected('saved role is not an active SDK member without MCP');
}

function currentClaudeV2Role(scope: ClaudeV2ProcessScope): CurrentClaudeRole {
  return {
    role: catRegistry.tryGet(scope.catId)?.config,
    available: isCatAvailable(scope.catId),
    profile:
      scope.executionAccount.authType === 'api_key'
        ? resolveByAccountRef(scope.projectRoot, scope.executionAccount.accountRef)
        : null,
  };
}

export function assertClaudeV2ImportRoleCurrent(scope: ClaudeV2ProcessScope): void {
  const current = currentClaudeV2Role(scope);
  assertClaudeV2Role(scope, current);
  managedGatewayEnv(scope, current.profile);
}

async function privateSessionPaths(scope: ClaudeV2ProcessScope, cwd: string) {
  const root = join(await realpath(resolveCatCafeDataRoot()), 'claude-v2-canary');
  const { catId, durableSessionId, executionAccount, projectRoot } = scope;
  const key = createHash('sha256')
    .update(JSON.stringify([catId, durableSessionId, executionAccount.accountRevision, projectRoot, cwd]))
    .digest('hex');
  return [root, join(root, key)] as const;
}

async function assertPrivateDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || !pathsEqual(await realpath(path), path))
    rejected('private state directory is unsafe');
}

async function privateSessionHome(scope: ClaudeV2ProcessScope, cwd: string) {
  const [root, home] = await privateSessionPaths(scope, cwd);
  for (const path of [root, home]) {
    const created = await mkdir(path, { recursive: true, mode: 0o700 });
    await assertPrivateDirectory(path);
    if (created) hardenPrivateDirectory(path);
  }
  if (!isPrivateDirectorySecure([root, home])) rejected('private state ACL is unsafe');
  return home;
}

export async function prepareClaudeV2ImportDestination(scope: ClaudeV2ProcessScope, cwd: string, sessionId: string) {
  if (!nativeId.test(sessionId)) rejected('native session ID is unsafe');
  const home = await privateSessionHome(scope, cwd);
  const transcript = claudeSessionTranscriptPath(home, cwd, sessionId);
  const project = dirname(transcript);
  for (const path of [dirname(project), project]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await assertPrivateDirectory(path);
  }
  return transcript;
}
