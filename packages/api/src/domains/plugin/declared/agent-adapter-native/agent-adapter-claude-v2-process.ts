import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { type CatConfig, catRegistry, type ExecutionAccountSnapshot } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime, AgentAdapterProcess } from '@clowder-ai/agent-contract';
import {
  type RuntimeProviderProfile,
  resolveByAccountRef,
  validateRuntimeProviderBinding,
} from '../../../../config/account-resolver.js';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { claudeExecutionAccountSnapshot } from '../../../../config/claude-token-account.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { resolveCmdShimScript } from '../../../../utils/cli-spawn-win.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
  type WindowsProviderLaunch,
  windowsProviderHostScopeFor,
} from '../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import {
  createUnixProviderHost,
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
  probeCliVersion,
} from './agent-adapter-platform-process.js';

export const claudeV2CanaryRoleRef = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';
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
  'agentProvider' | 'clientId' | 'carrier' | 'configurationSource' | 'accountBindingMode' | 'accountRef' | 'mcpSupport'
>;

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
  throw new HostProviderLaunchRejected(`Claude SDK V2 canary: ${reason}`);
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
    !profile.baseUrl ||
    !URL.canParse(profile.baseUrl) ||
    claudeExecutionAccountSnapshot(profile).accountRevision !== executionAccount.accountRevision ||
    validateRuntimeProviderBinding('anthropic', profile, model)
  )
    rejected('custom gateway account is unavailable or changed');
  const url = new URL(profile.baseUrl);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.hostname === 'api.anthropic.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    rejected('custom gateway address is unavailable');
  return {
    ANTHROPIC_BASE_URL: profile.baseUrl.replace(/\/v1\/?$/, ''),
    ANTHROPIC_API_KEY: profile.apiKey,
    ...(loopback ? { NO_PROXY: '127.0.0.1,localhost,::1' } : {}),
  };
}

/** Validate only the frozen scope and the current saved account before creating a native lease. */
export function authorizeClaudeV2Process(
  scope: ClaudeV2ProcessScope,
  request: Parameters<OpenProcess>[0],
  { role, profile, available }: { role?: CanaryRole; profile: RuntimeProviderProfile | null; available: boolean },
) {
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
    role.agentProvider !== claudeV2CanaryRoleRef ||
    role.clientId !== 'anthropic' ||
    role.carrier !== 'sdk' ||
    role.configurationSource !== 'managed_account' ||
    role.accountBindingMode !== 'override' ||
    role.accountRef !== executionAccount.accountRef ||
    role.mcpSupport !== false
  )
    rejected('saved role is not an active tool-free canary');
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
    '',
    '--setting-sources=',
    '--strict-mcp-config',
    '--permission-mode',
    'plan',
  ];
  if (
    request.hostSessionId !== invocationId ||
    request.args.length !== args.length ||
    request.args.some((arg, index) => arg !== args[index])
  )
    rejected('SDK argv exceeds the process grant');
  return { args, gatewayEnv: managedGatewayEnv(scope, profile) };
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
    const version = await probeCliVersion(executable, signal);
    if (!version) rejected('native executable version is not verified');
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

async function privateSessionHome(scope: ClaudeV2ProcessScope, cwd: string) {
  const root = join(await realpath(resolveCatCafeDataRoot()), 'claude-v2-canary');
  const { catId, durableSessionId, executionAccount, projectRoot } = scope;
  const key = createHash('sha256')
    .update(JSON.stringify([catId, durableSessionId, executionAccount.accountRevision, projectRoot, cwd]))
    .digest('hex');
  const home = join(root, key);
  for (const path of [root, home]) {
    const created = await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory() || !pathsEqual(await realpath(path), path))
      rejected('private state directory is unsafe');
    if (created) hardenPrivateDirectory(path);
  }
  if (!isPrivateDirectorySecure([root, home])) rejected('private state ACL is unsafe');
  return home;
}

/** Capture the exact invocation Job on the Host before entering the plugin Worker. */
export function createClaudeV2OpenProcess(
  scope: ClaudeV2ProcessScope,
  onFailure?: (detail: { code?: string; message: string }) => void,
): OpenProcess {
  const job = windowsProviderHostScopeFor(scope.invocationId);
  if (!job || job.execution.catId !== scope.catId) rejected('Invocation process authority is unavailable');
  let launched = false;
  return async (request, signal) => {
    signal.throwIfAborted();
    if (launched) rejected('process grant is already used');
    const authorize = () =>
      authorizeClaudeV2Process(scope, request, {
        role: catRegistry.tryGet(scope.catId)?.config,
        available: isCatAvailable(scope.catId),
        profile:
          scope.executionAccount.authType === 'api_key'
            ? resolveByAccountRef(scope.projectRoot, scope.executionAccount.accountRef)
            : null,
      });
    authorize();
    launched = true;
    const native = await resolvePinnedClaudeExecutable(signal);
    if (!native) rejected('native executable is unavailable');
    const cwd = await realpath(scope.cwd);
    const home = await privateSessionHome(scope, cwd);
    const host = await job.take();
    if ((await realpath(scope.cwd)) !== cwd) rejected('physical workspace changed');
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
