import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import {
  hardenPrivateDirectory,
  isPrivateDirectorySecure,
} from '../../agent-adapter/agent-adapter-platform-process.js';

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
