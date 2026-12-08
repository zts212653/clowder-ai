import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { observeCliExecutionProcess } from '../../../../../utils/CliExecutionObservation.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { resolveCmdShimScript } from '../../../../../utils/cli-spawn-win.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type { WindowsProviderHost, WindowsProviderLaunch } from '../../../../../utils/windows-provider-host.js';
import {
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
  launchPlatformAgentAdapterProcess,
  probeCliVersion,
} from '../../agent-adapter/agent-adapter-platform-process.js';

export const codexV2AppServerArgs = ['app-server'] as const;

export interface CodexV2GatewayLaunch {
  readonly catId: string;
  readonly durableSessionId: string;
  readonly accountRevision: string;
  readonly credentialVersion: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly loopback: boolean;
}

export function codexV2LaunchRejected(reason: string): never {
  throw new Error(`Codex V2: ${reason}`);
}

export function parseCompatibleCodexVersion(output: string): string | undefined {
  const version = /^codex-cli[ \t]+(\d+\.\d+\.\d+)[ \t]*\r?$/m.exec(output)?.[1];
  if (!version) return;
  const [major, minor] = version.split('.').map(Number);
  if (major > 0 || minor >= 173) return version;
}

async function inspectCodexBinary(signal: AbortSignal) {
  const discovered = resolveCliCommand('codex');
  if (!discovered) return;
  const entry = process.platform === 'win32' ? (resolveCmdShimScript(discovered) ?? discovered) : discovered;
  const command =
    process.platform !== 'win32' || /\.exe$/i.test(entry)
      ? entry
      : basename(entry) === 'codex.js' && process.arch === 'x64'
        ? join(
            dirname(dirname(entry)),
            'node_modules',
            '@openai',
            'codex-win32-x64',
            'vendor',
            'x86_64-pc-windows-msvc',
            'bin',
            'codex.exe',
          )
        : undefined;
  if (!command || !isAbsolute(command)) codexV2LaunchRejected('native executable path unavailable');
  const executable = await realpath(command);
  if (
    !(await lstat(executable)).isFile() ||
    (process.platform === 'win32' && basename(executable).toLowerCase() !== 'codex.exe')
  )
    codexV2LaunchRejected('native executable path unavailable');
  const version = await probeCliVersion(executable, signal, parseCompatibleCodexVersion, { isolatedEnv: true });
  if (!version) codexV2LaunchRejected('native executable requires Codex 0.173.0 or newer');
  return { executable, version };
}

export async function resolveCodexExecutable(signal: AbortSignal) {
  return (await inspectCodexBinary(signal))?.executable;
}

export async function inspectCodexExecutable(signal: AbortSignal) {
  try {
    const result = await inspectCodexBinary(signal);
    if (!result) return { status: 'not-installed' as const };
    return { status: 'ready' as const, version: result.version };
  } catch {
    signal.throwIfAborted();
    return { status: 'unavailable' as const, reason: 'codex_v2_native_version_unavailable' };
  }
}

export function codexV2SessionScopeKey(cwd: string, gateway: CodexV2GatewayLaunch) {
  const { catId, durableSessionId, accountRevision, credentialVersion } = gateway;
  return createHash('sha256')
    .update(JSON.stringify([catId, durableSessionId, accountRevision, credentialVersion, cwd]))
    .digest('hex');
}

export async function createPrivateCodexV2Home(
  cwd: string,
  gateway: CodexV2GatewayLaunch,
  provider: 'clowder_gateway' | 'custom' = 'clowder_gateway',
) {
  const { baseUrl, loopback } = gateway;
  const root = join(await realpath(resolveCatCafeDataRoot()), 'codex-v2-canary');
  const home = join(root, codexV2SessionScopeKey(cwd, gateway));
  for (const dir of [root, home]) {
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory() || !pathsEqual(await realpath(dir), dir))
      codexV2LaunchRejected('private state directory is unsafe');
    if (created) hardenPrivateDirectory(dir);
  }
  if (!isPrivateDirectorySecure([root, home])) codexV2LaunchRejected('private state ACL is unsafe');
  const config = join(home, 'config.toml');
  const expected = [
    `model_provider = "${provider}"`,
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    'web_search = "disabled"',
    'check_for_update_on_startup = false',
    'mcp_servers = {}',
    '[features]',
    'shell_tool = false',
    'unified_exec = false',
    'hooks = false',
    'plugins = false',
    'apps = false',
    ...(loopback ? ['respect_system_proxy = false'] : []),
    `[projects.${JSON.stringify(cwd)}]`,
    'trust_level = "untrusted"',
    `[model_providers.${provider}]`,
    'name = "Clowder custom gateway"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    'env_key = "CLOWDER_CODEX_V2_GATEWAY_KEY"',
    'requires_openai_auth = false',
    '',
  ].join('\n');
  await writeFile(config, expected, { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (
    !(await lstat(config)).isFile() ||
    !pathsEqual(await realpath(config), config) ||
    (await readFile(config, 'utf8')) !== expected
  )
    codexV2LaunchRejected('private Codex configuration changed');
  return home;
}

export function launchCodexV2Process(
  host: WindowsProviderHost,
  command: string,
  cwd: string,
  home: string,
  gateway: CodexV2GatewayLaunch & { readonly proxyEnv: Readonly<Record<string, string>> },
  onFailure?: (detail: { code?: string; message: string }) => void,
): AgentAdapterProcess {
  const { SystemRoot, WINDIR, ComSpec, PATHEXT, PATH } = process.env;
  return launchCodexV2AppServer(
    host,
    {
      command,
      args: codexV2AppServerArgs,
      cwd,
      env: {
        SystemRoot,
        WINDIR,
        ComSpec,
        PATHEXT,
        PATH,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: home,
        CODEX_SQLITE_HOME: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TEMP: home,
        TMP: home,
        TMPDIR: home,
        CLOWDER_CODEX_V2_GATEWAY_KEY: gateway.apiKey,
        ...gateway.proxyEnv,
      },
    },
    onFailure,
  );
}

export function launchCodexV2AppServer(
  host: WindowsProviderHost,
  plan: WindowsProviderLaunch,
  onFailure?: (detail: { code?: string; message: string }) => void,
  observeStderr?: { onLine(line: string): void; retainLine(line: string): boolean },
): AgentAdapterProcess {
  return launchPlatformAgentAdapterProcess(
    {
      ...host,
      launch(launchPlan) {
        const child = host.launch(launchPlan);
        // Process exit is observed here. Closing the whole tree still requires the Job's verdict.
        observeCliExecutionProcess(child, host.linkedExecution);
        return child;
      },
    },
    plan,
    { enforceJobAbsent: false, onFailure, observeStderr },
  );
}
