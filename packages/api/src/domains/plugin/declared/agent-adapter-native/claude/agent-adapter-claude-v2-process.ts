import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { type CatConfig, catRegistry, type ExecutionAccountSnapshot } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime, AgentAdapterProcess } from '@clowder-ai/agent-contract';
import {
  type RuntimeProviderProfile,
  resolveByAccountRef,
  validateRuntimeProviderBinding,
} from '../../../../../config/account-resolver.js';
import { resolveAccountStoreTopology } from '../../../../../config/account-store-topology.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { claudeExecutionAccountSnapshot } from '../../../../../config/claude-token-account.js';
import { PROVIDER_BASE_URLS } from '../../../../../config/provider-endpoint.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { resolveCmdShimScript } from '../../../../../utils/cli-spawn-win.js';
import { isPathUnderRoots, pathsEqual } from '../../../../../utils/project-path.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
  type WindowsProviderLaunch,
  windowsProviderHostScopeFor,
} from '../../../../../utils/windows-provider-host.js';
import { sessionImplementationKey } from '../../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { claudeSessionTranscriptPath } from '../../../../cats/services/session/import/claude-transcript-path.js';
import {
  matchesRuntimeOfficialAgentProvider,
  resolveRuntimeMemberSessionRef,
} from '../../agent-adapter-official-clients.js';
import {
  createUnixProviderHost,
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
  probeCliVersion,
} from '../agent-adapter-platform-process.js';

export const claudeV2CanaryRoleRef = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';

export function hasClaudeSdkBinding(member: Parameters<typeof resolveRuntimeMemberSessionRef>[0]): boolean {
  const ref = resolveRuntimeMemberSessionRef(member);
  return ref !== undefined && matchesRuntimeOfficialAgentProvider(sessionImplementationKey(ref), claudeV2CanaryRoleRef);
}

const executablePins = new Map([
  [
    '2d475c75332dfeb351a5b3596afdef2d9c9a221364b8c975c52bf350a3f62886',
    { version: '2.1.334', supportsWindowsLocalProfile: false },
  ],
  [
    '4aae08c238a535bc3671ef0d0745a18dafe5f237c008b33bbb48b7b27bfecd49',
    { version: '2.1.335', supportsWindowsLocalProfile: true },
  ],
  [
    '22c67de30d21ccd540329b9c81d045f023338be79ebfbce700be8656bae44a9a',
    { version: '2.1.337', supportsWindowsLocalProfile: true },
  ],
]);
const nativeId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type OpenProcess = NonNullable<AgentAdapterNativeRuntime['openProcess']>;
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
  readonly nativeRead?: boolean;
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
  if (scope.nativeRead && role.executionApproval !== 'auto') rejected('saved role does not permit automatic approval');
}

export function allowsClaudeV2NativeRead(catId: string): boolean {
  const role = catRegistry.tryGet(catId)?.config;
  return role?.executionApproval === 'auto' && role.mcpSupport === false;
}

export async function isClaudeV2ReadWorkspaceSeparated(
  { cwd, projectRoot }: Pick<ClaudeV2ProcessScope, 'cwd' | 'projectRoot'>,
  protectedHostPaths: readonly string[] = [],
) {
  const workspace = await realpath(cwd);
  const { primaryRoot, legacyRoot } = resolveAccountStoreTopology(projectRoot);
  const roots = [
    join(primaryRoot, '.cat-cafe'),
    resolveCatCafeDataRoot(),
    ...protectedHostPaths.map((path) => resolve(path)),
  ];
  if (legacyRoot) roots.push(join(legacyRoot, '.cat-cafe'));
  const physicalRoots = await Promise.all(
    roots.map((root) =>
      realpath(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return root;
        throw error;
      }),
    ),
  );
  return ![...roots, ...physicalRoots].some(
    (root) => isPathUnderRoots(root, [workspace]) || isPathUnderRoots(workspace, [root]),
  );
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

/** Validate only the frozen scope and the current saved account before creating a native lease. */
export function authorizeClaudeV2Process(
  scope: ClaudeV2ProcessScope,
  request: Parameters<OpenProcess>[0],
  current: CurrentClaudeRole,
) {
  assertClaudeV2Role(scope, current);
  const { model, effort, resumeNativeSessionId, invocationId, nativeRead } = scope;
  const args = [
    '--output-format',
    'stream-json',
    '--verbose',
    '--input-format',
    'stream-json',
    ...(effort ? ['--effort', effort] : []),
    '--model',
    model,
    ...(resumeNativeSessionId ? [`--resume=${resumeNativeSessionId}`] : []),
    '--tools',
    nativeRead ? 'Read' : '',
    '--setting-sources=',
    '--strict-mcp-config',
    '--permission-mode',
    nativeRead ? 'default' : 'plan',
  ];
  if (
    request.hostSessionId !== invocationId ||
    request.args.length !== args.length ||
    request.args.some((arg, index) => arg !== args[index])
  )
    rejected('SDK argv exceeds the process grant');
  return { args, gatewayEnv: managedGatewayEnv(scope, current.profile) };
}

export async function resolvePinnedClaudeExecutable(signal: AbortSignal, command?: string) {
  signal.throwIfAborted();
  const selected = command ?? resolveCliCommand('claude');
  if (!selected) return;
  if (process.platform !== 'win32') {
    if (!isAbsolute(selected)) rejected('native executable is not verified');
    const executable = await realpath(selected);
    const info = await lstat(executable).catch(() => undefined);
    if (!info?.isFile()) rejected('native executable is not verified');
    const version = (await probeCliVersion(executable, signal)) ?? '2.1.335';
    return { executable, version, supportsWindowsLocalProfile: false };
  }
  const entry = /\.cmd$/i.test(selected) ? resolveCmdShimScript(selected) : selected;
  if (!entry || !isAbsolute(entry) || !/\.exe$/i.test(entry)) rejected('native executable is not verified');
  const executable = await realpath(entry);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(executable, { signal })) hash.update(chunk);
  const pin = executablePins.get(hash.digest('hex'));
  if (!pin) rejected('native executable is not verified');
  return { executable, ...pin };
}

export async function inspectPinnedClaudeExecutable(signal: AbortSignal) {
  try {
    const native = await resolvePinnedClaudeExecutable(signal);
    return native ? { status: 'ready' as const, version: native.version } : { status: 'not-installed' as const };
  } catch {
    signal.throwIfAborted();
    return { status: 'unavailable' as const, reason: 'claude_v2_native_pin_unavailable' };
  }
}

export function launchWindowsAgentAdapterProcess(
  host: WindowsProviderHost,
  plan: WindowsProviderLaunch,
): AgentAdapterProcess {
  return launchPlatformAgentAdapterProcess(host, plan);
}

/** Run only a tool-free metadata query, under a fresh profile and one owned Windows Job. */
export async function withClaudeV2CatalogProcess<T>(
  command: string,
  requestId: string,
  lifetime: AbortSignal,
  read: (openProcess: OpenProcess, cwd: string) => Promise<T>,
) {
  const args = [
    '--output-format',
    'stream-json',
    '--verbose',
    '--input-format',
    'stream-json',
    '--tools',
    '',
    '--setting-sources=',
    '--strict-mcp-config',
    '--permission-mode',
    'plan',
    '--no-session-persistence',
  ];
  let host: WindowsProviderHost | undefined;
  let launch: Promise<AgentAdapterProcess> | undefined;
  lifetime.throwIfAborted();
  const temp = await realpath(tmpdir());
  const scratch = await mkdtemp(join(temp, 'clowder-claude-catalog-'));
  try {
    const home = await realpath(scratch);
    if (!pathsEqual(dirname(home), temp)) rejected('catalog scratch directory is outside temp');
    hardenPrivateDirectory(home);
    const cwd = join(home, 'workspace');
    await mkdir(cwd);
    return await read(async (request, signal) => {
      const operation = AbortSignal.any([lifetime, signal]);
      operation.throwIfAborted();
      if (
        launch ||
        request.hostSessionId !== requestId ||
        request.args.length !== args.length ||
        request.args.some((arg, index) => arg !== args[index])
      )
        rejected('SDK catalog argv exceeds the process grant');
      launch = (async () => {
        const native = await resolvePinnedClaudeExecutable(operation, command);
        if (!native) rejected('native executable is unavailable');
        host = process.platform === 'win32' ? await prepareWindowsProviderHost() : createUnixProviderHost();
        operation.throwIfAborted();
        const { SystemRoot, WINDIR, ComSpec, PATHEXT, PATH } = process.env;
        return launchPlatformAgentAdapterProcess(host, {
          command: native.executable,
          args,
          cwd,
          env: {
            SystemRoot,
            WINDIR,
            ComSpec,
            PATHEXT,
            PATH,
            HOME: home,
            USERPROFILE: home,
            APPDATA: home,
            LOCALAPPDATA: home,
            TMP: home,
            TEMP: home,
            TMPDIR: home,
            CLAUDE_CONFIG_DIR: home,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_AUTOUPDATER: '1',
            DISABLE_ERROR_REPORTING: '1',
            DISABLE_TELEMETRY: '1',
          },
        });
      })();
      return launch;
    }, cwd);
  } finally {
    await launch?.catch(() => undefined);
    if (host && (await host.close()).verdict !== 'absent') rejected('SDK catalog Job exit is unconfirmed');
    await rm(scratch, { recursive: true, force: true });
  }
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

/** Match the verified Claude Code versions' project key without opening or creating a transcript. */
export async function hasClaudeV2ResumeTranscript(scope: ClaudeV2ProcessScope, sessionId: string): Promise<boolean> {
  if (!nativeId.test(sessionId)) return false;
  if (!isAbsolute(scope.cwd) || !isAbsolute(scope.projectRoot)) rejected('execution scope is unavailable');
  const cwd = await realpath(scope.cwd).catch(() => rejected('physical workspace is unavailable'));
  try {
    const [root, home] = await privateSessionPaths(scope, cwd);
    const transcript = claudeSessionTranscriptPath(home, cwd, sessionId);
    const project = dirname(transcript);
    for (const path of [root, home, dirname(project), project]) await assertPrivateDirectory(path);
    if (!(await lstat(transcript)).isFile() || !pathsEqual(await realpath(transcript), transcript))
      rejected('private transcript is unsafe');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    if (error instanceof HostProviderLaunchRejected) throw error;
    rejected('private transcript could not be verified');
  }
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

/** Capture the native process scope for this invocation before entering the plugin Worker. */
export function createClaudeV2OpenProcess(
  scope: ClaudeV2ProcessScope,
  protectedHostPaths: readonly string[] = [],
  onFailure?: (detail: { code?: string; message: string }) => void,
): OpenProcess {
  const job = windowsProviderHostScopeFor(scope.invocationId);
  if (!job || job.execution.catId !== scope.catId) rejected('Invocation process authority is unavailable');
  let launched = false;
  return async (request, signal) => {
    signal.throwIfAborted();
    if (launched) rejected('process grant is already used');
    const authorize = () => authorizeClaudeV2Process(scope, request, currentClaudeV2Role(scope));
    authorize();
    launched = true;
    const native = await resolvePinnedClaudeExecutable(signal);
    if (!native) rejected('native executable is unavailable');
    const cwd = await realpath(scope.cwd);
    const home = await privateSessionHome(scope, cwd);
    const host = await job.take();
    if ((await realpath(scope.cwd)) !== cwd) rejected('physical workspace changed');
    if (scope.nativeRead && !(await isClaudeV2ReadWorkspaceSeparated(scope, protectedHostPaths).catch(() => false)))
      rejected('workspace overlaps Host storage');
    const { args, gatewayEnv } = authorize();
    signal.throwIfAborted();
    const { SystemRoot, WINDIR, ComSpec, PATHEXT, PATH } = process.env;
    return launchPlatformAgentAdapterProcess(
      host,
      {
        command: native.executable,
        args,
        cwd,
        env: {
          SystemRoot,
          WINDIR,
          ComSpec,
          PATHEXT,
          PATH,
          HOME: home,
          USERPROFILE: home,
          APPDATA: home,
          LOCALAPPDATA: home,
          TMP: home,
          TEMP: home,
          TMPDIR: home,
          CLAUDE_CONFIG_DIR: home,
          CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_ERROR_REPORTING: '1',
          DISABLE_TELEMETRY: '1',
          ...gatewayEnv,
        },
      },
      { onFailure },
    );
  };
}
