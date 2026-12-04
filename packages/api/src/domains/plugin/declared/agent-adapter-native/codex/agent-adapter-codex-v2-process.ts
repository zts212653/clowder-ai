import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import {
  areWin32DirectoriesAclPrivate,
  hardenWin32PrivateDirectoryAcl,
} from '../../../../../config/win32-fs-security.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { resolveCmdShimScript } from '../../../../../utils/cli-spawn-win.js';
import type { WindowsProviderHost, WindowsProviderLaunch } from '../../../../../utils/windows-provider-host.js';

const executableDigest = 'ca2ad541683b3743e62bc3fb8b4d226bb4b88b555314e902a9851b45dd5fcaf7';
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
  throw new Error(`Codex V2 canary: ${reason}`);
}

export async function resolvePinnedExecutable(signal: AbortSignal) {
  const discovered = resolveCliCommand('codex');
  if (!discovered) return;
  const entry = resolveCmdShimScript(discovered) ?? discovered;
  const command = /\.exe$/i.test(entry)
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
  if (!command || !isAbsolute(command)) codexV2LaunchRejected('native executable not verified');
  const physical = await realpath(command);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(physical, { signal, highWaterMark: 1_048_576 })) hash.update(chunk);
  if (hash.digest('hex') !== executableDigest) codexV2LaunchRejected('native executable not verified');
  return physical;
}

export async function inspectPinnedCodexExecutable(signal: AbortSignal) {
  try {
    return (await resolvePinnedExecutable(signal))
      ? { status: 'ready' as const, version: '0.173.0' }
      : { status: 'not-installed' as const };
  } catch {
    signal.throwIfAborted();
    return { status: 'unavailable' as const, reason: 'codex_v2_native_pin_unavailable' };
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
    if (!(await lstat(dir)).isDirectory() || (await realpath(dir)).toLowerCase() !== dir.toLowerCase())
      codexV2LaunchRejected('private state directory is unsafe');
    if (created) hardenWin32PrivateDirectoryAcl(dir);
  }
  if (!areWin32DirectoriesAclPrivate([root, home])) codexV2LaunchRejected('private state ACL is unsafe');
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
    (await realpath(config)).toLowerCase() !== config.toLowerCase() ||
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
  gateway: CodexV2GatewayLaunch,
): AgentAdapterProcess {
  const { SystemRoot, WINDIR, ComSpec, PATHEXT, PATH } = process.env;
  return launchCodexV2AppServer(host, {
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
      ...(gateway.loopback ? { NO_PROXY: '127.0.0.1,localhost,::1' } : {}),
    },
  });
}

export function launchCodexV2AppServer(host: WindowsProviderHost, plan: WindowsProviderLaunch): AgentAdapterProcess {
  const child = host.launch(plan);
  const closed = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  void closed.catch(() => {});
  const { stdout, stderr, stdin } = child;
  if (!stdout || !stderr || !stdin) codexV2LaunchRejected('native provider has no stdio');
  return {
    stdout,
    stderr,
    write: (chunk) =>
      new Promise((resolve, reject) => stdin.write(chunk, (error) => (error ? reject(error) : resolve()))),
    async endInput() {
      stdin.end();
    },
    exit: (async function* () {
      yield await closed;
    })(),
    async terminate() {
      await host.close();
      await closed;
    },
  };
}
