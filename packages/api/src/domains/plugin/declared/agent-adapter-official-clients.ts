import type { CatConfig } from '@cat-cafe/shared';
import type { SessionImplementationRef } from '../../cats/services/agents/session-contract/implementation-registry.js';
import { resolveMemberSessionRef } from '../../cats/services/agents/session-contract/plugin-agent-provider.js';
import type { PluginPackageProvenance } from '../host-inventory/types.js';

export const officialDshClient = {
  pluginId: 'official.agent-dsh',
  contributionId: 'dsh',
  catalogId: 'official.agent-dsh',
  packageName: '@clowder-ai/agent-dsh',
  command: 'dsh',
} as const;
export const dshDesktopAdapterRef = 'plugin:official.agent-dsh/dsh';
export const kimiAdapter = { pluginId: 'official.agent-kimi', contributionId: 'kimi' } as const;
export const kimiAdapterRef = `plugin:${kimiAdapter.pluginId}/${kimiAdapter.contributionId}` as const;
/** The native Kimi carrier now belongs to its adapter. The saved member is unchanged. */
export function resolveRuntimeMemberSessionRef(
  member: Pick<CatConfig, 'clientId' | 'carrier' | 'agentProvider'>,
  legacy?: SessionImplementationRef,
  nested?: unknown,
): SessionImplementationRef | undefined {
  const saved = resolveMemberSessionRef(member.agentProvider, legacy, nested);
  return saved ?? (member.clientId === 'kimi' && member.carrier !== 'acp' ? kimiAdapter : undefined);
}

export const agyAdapterRef = 'plugin:official.agent-agy/agy';
// This one reviewed archive can use the local Owner installation path before its catalog release.
const approvedDshDesktopArchiveDigest =
  'sha512-RCizrilKZxGxU4nQX4SvhlJ4//7wphwHZ0QZznYRs7Zbhzhr6ua6Qf6UMnf7EING6d6/xn8SPiS6v/RHn94bGQ==';

export const officialNativeClients = [
  {
    ...kimiAdapter,
    legacyDiscoveryId: 'kimi',
    catalogId: 'official.agent-kimi',
    packageName: '@clowder-ai/agent-kimi',
    command: 'kimi',
    terminalCommand: '/usage',
  },
  {
    pluginId: 'official.agent-codex',
    legacyDiscoveryId: 'codex',
    contributionId: 'codex',
    catalogId: 'official.agent-codex',
    packageName: '@clowder-ai/agent-codex',
    command: 'codex',
    terminalCommand: undefined,
  },
  {
    pluginId: 'official.agent-claude-code',
    legacyDiscoveryId: 'claude',
    contributionId: 'claude-code',
    catalogId: 'official.agent-claude-code',
    packageName: '@clowder-ai/agent-claude-code',
    command: 'claude',
    terminalCommand: undefined,
  },
  {
    pluginId: 'official.agent-agy',
    legacyDiscoveryId: 'agy-native',
    contributionId: 'agy',
    catalogId: 'official.agent-agy',
    packageName: '@clowder-ai/agent-agy',
    command: 'agy',
    terminalCommand: undefined,
  },
  { ...officialDshClient, legacyDiscoveryId: undefined, terminalCommand: undefined },
];

export function matchesOfficialAgentCatalog(
  client: Pick<(typeof officialNativeClients)[number], 'catalogId' | 'packageName'>,
  source: PluginPackageProvenance | undefined,
) {
  return (
    source?.kind === 'catalog' && source.catalogId === client.catalogId && source.packageName === client.packageName
  );
}

export function matchesOfficialAgentSource(
  ref: { pluginId: string; contributionId: string },
  client: { catalogId: string; packageName: string },
  source: PluginPackageProvenance | undefined,
  packageDigest: string,
) {
  return (
    matchesOfficialAgentCatalog(client, source) ||
    (ref.pluginId === officialDshClient.pluginId &&
      ref.contributionId === officialDshClient.contributionId &&
      client.catalogId === officialDshClient.catalogId &&
      client.packageName === officialDshClient.packageName &&
      source?.kind === 'local-archive' &&
      source.packageName === officialDshClient.packageName &&
      packageDigest === approvedDshDesktopArchiveDigest)
  );
}
