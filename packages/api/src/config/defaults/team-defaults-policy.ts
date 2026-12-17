import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseTeamDefaultsPolicy, type TeamDefaultsPolicy } from '@cat-cafe/shared';
import { resolveRuntimeAssetRoot } from '../../utils/monorepo-root.js';

export const TEAM_DEFAULTS_POLICY_ENV = 'CLOWDER_TEAM_DEFAULTS_POLICY';
export const TEAM_DEFAULTS_POLICY_FILE_ENV = 'CLOWDER_TEAM_DEFAULTS_POLICY_FILE';

/** Optional read-only deployment file; absent means the public default behaviour. */
export function defaultTeamDefaultsPolicyPath(runtimeRoot = resolveRuntimeAssetRoot()): string {
  return join(runtimeRoot, 'bundled', 'team-defaults-policy.json');
}

function defaultPolicyPaths(runtimeRoot = resolveRuntimeAssetRoot()): string[] {
  return [
    defaultTeamDefaultsPolicyPath(runtimeRoot),
    // The frozen API package is also copied under packages/api in installed layouts.
    join(runtimeRoot, 'packages', 'api', 'bundled', 'team-defaults-policy.json'),
  ];
}

function parsePolicyText(raw: string): TeamDefaultsPolicy | undefined {
  try {
    return parseTeamDefaultsPolicy(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return undefined;
  }
}

/**
 * Resolution order: inline JSON environment value, explicit file environment value,
 * then the deployment's optional bundled file. An explicitly selected invalid value
 * disables the policy rather than silently reading a different source.
 */
export async function loadTeamDefaultsPolicy(
  options: { env?: NodeJS.ProcessEnv; runtimeRoot?: string } = {},
): Promise<TeamDefaultsPolicy | undefined> {
  const env = options.env ?? process.env;
  const inline = env[TEAM_DEFAULTS_POLICY_ENV]?.trim();
  if (inline) return parsePolicyText(inline);
  const configuredFile = env[TEAM_DEFAULTS_POLICY_FILE_ENV]?.trim();
  if (configuredFile) {
    try {
      return parsePolicyText(await readFile(configuredFile, 'utf8'));
    } catch {
      return undefined;
    }
  }
  for (const file of defaultPolicyPaths(options.runtimeRoot)) {
    try {
      return parsePolicyText(await readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return undefined;
    }
  }
  return undefined;
}
