import { posix, win32 } from 'node:path';
import type { CatConfig } from '@cat-cafe/shared';

export const openCodeV2CanaryRole = {
  pluginId: 'local.agent-opencode-run-json-candidate',
  contributionId: 'opencode-run-json',
} as const;
export const openCodeV2CanaryRoleRef =
  `plugin:${openCodeV2CanaryRole.pluginId}/${openCodeV2CanaryRole.contributionId}` as const;

export type OpenCodeRunJsonRole = Pick<
  CatConfig,
  | 'clientId'
  | 'carrier'
  | 'agentProvider'
  | 'configurationSource'
  | 'defaultModel'
  | 'accountBindingMode'
  | 'accountRef'
  | 'mcpSupport'
  | 'env'
  | 'cliConfigArgs'
  | 'commandArgs'
  | 'cli'
  | 'executionApproval'
  | 'contextWindow'
>;

const incompatibleEnv = [
  'OPENCODE_DATA_DIR',
  'OPENCODE_DB',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_PERMISSION',
];

export function openCodeDataAuthority(env: NodeJS.ProcessEnv, platform = process.platform) {
  if (incompatibleEnv.some((key) => env[key])) return;
  const path = platform === 'win32' ? win32 : posix;
  const dataHome = env.CAT_CAFE_OPENCODE_DATA_HOME ?? env.XDG_DATA_HOME;
  if (dataHome !== undefined) return path.isAbsolute(dataHome) ? { root: dataHome, parts: [] } : undefined;
  // Pinned Windows OpenCode uses USERPROFILE, even when HOME is set to a different directory.
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  if (home && path.isAbsolute(home)) return { root: home, parts: ['.local', 'share'] };
}

export function supportsOpenCodeRunJsonRole(role: Partial<OpenCodeRunJsonRole>): boolean {
  return (
    role.clientId === 'opencode' &&
    role.carrier === 'cli' &&
    role.configurationSource === 'native_tool' &&
    role.mcpSupport === false &&
    role.executionApproval !== 'ask_user' &&
    !role.accountRef &&
    role.accountBindingMode !== 'override' &&
    !role.cliConfigArgs?.length &&
    !Object.keys(role.env ?? {}).length &&
    (!role.cli || role.cli.command === 'opencode')
  );
}

export function usesDefaultOpenCodeRunJson(
  role: Partial<OpenCodeRunJsonRole>,
  env = process.env,
  platform = process.platform,
): boolean {
  const model = role.defaultModel?.trim();
  const args = role.cli?.defaultArgs;
  return (
    role.agentProvider === undefined &&
    supportsOpenCodeRunJsonRole(role) &&
    role.contextWindow === undefined &&
    !role.commandArgs?.length &&
    (!role.defaultModel || Boolean(model && !model.startsWith('-'))) &&
    (!args?.length || (args.length === 3 && args[0] === 'run' && args[1] === '--format' && args[2] === 'json')) &&
    !role.cli?.effort &&
    !env.OPENCODE_TEST_HOME &&
    !env.OPENCODE_API_KEY &&
    !env.OPENCODE_BASE_URL &&
    Boolean(openCodeDataAuthority(env, platform))
  );
}
