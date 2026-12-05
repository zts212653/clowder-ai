import type { CatConfig } from '@cat-cafe/shared';
import type { SessionImplementationRef } from '../../cats/services/agents/session-contract/implementation-registry.js';
import { BUNDLED_AGENT_BINDINGS } from '../bundled-plugin-definitions.js';
import type { PluginPackageProvenance } from '../host-inventory/types.js';
import { createOfficialAgentBindings } from './agent-adapter/official-agent-bindings.js';
import { openCodeV2CanaryRole } from './agent-adapter-native/opencode-run-json-role.js';

export const codexV2CanaryPluginId = 'local.agent-codex-app-server-candidate';
export const claudeV2CanaryPluginId = 'local.agent-claude-code-sdk-candidate';

export const officialDshClient = {
  pluginId: 'official.agent-dsh',
  contributionId: 'dsh',
  catalogId: 'official.agent-dsh',
  packageName: '@clowder-ai/agent-dsh',
  command: 'dsh',
} as const;
export const dshDesktopAdapterRef = 'plugin:official.agent-dsh/dsh';
export const agyAdapterRef = 'plugin:official.agent-agy/agy';
export const codexAdapter = {
  pluginId: 'official.agent-codex',
  contributionId: 'codex',
  catalogId: 'official.agent-codex',
  packageName: '@clowder-ai/agent-codex',
} as const;
export const codexAdapterRef = 'plugin:official.agent-codex/codex';
export const claudeAdapterRef = 'plugin:official.agent-claude-code/claude-code';
export const openCodeAdapter = {
  pluginId: 'official.agent-opencode',
  contributionId: 'opencode',
  catalogId: 'official.agent-opencode',
  packageName: '@clowder-ai/agent-opencode',
  command: 'opencode',
} as const;
export const openCodeAdapterRef = `plugin:${openCodeAdapter.pluginId}/${openCodeAdapter.contributionId}` as const;
export const kimiAdapter = { pluginId: 'official.agent-kimi', contributionId: 'kimi' } as const;
export const kimiAdapterRef = `plugin:${kimiAdapter.pluginId}/${kimiAdapter.contributionId}` as const;

export const officialAgentBindings = createOfficialAgentBindings(BUNDLED_AGENT_BINDINGS);

export const resolveCanonicalFirstPartyPluginRef = officialAgentBindings.implicit;
export const officialFirstPartyPluginMetadata = officialAgentBindings.metadata;

export function matchesRuntimeOfficialAgentProvider(saved: string | null | undefined, historicalRef: string): boolean {
  if (saved === historicalRef) return true;
  const expected = officialAgentBindings.metadata(historicalRef);
  return expected !== undefined && officialAgentBindings.metadata(saved) === expected;
}

/** Resolve execution ownership without mutating the saved member or consulting plugin readiness. */
export function resolveRuntimeMemberSessionRef(
  member: Pick<CatConfig, 'clientId' | 'carrier' | 'agentProvider'>,
  legacy?: SessionImplementationRef,
  nested?: unknown,
): SessionImplementationRef | undefined {
  return officialAgentBindings.resolve(member, legacy, nested);
}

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
    ...codexAdapter,
    legacyDiscoveryId: 'codex',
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
  { ...openCodeAdapter, legacyDiscoveryId: undefined, terminalCommand: undefined },
  { ...officialDshClient, legacyDiscoveryId: undefined, terminalCommand: undefined },
];

/** A rejected native archive must never receive a role prompt through the portable Worker path. */
export const nativeSessionPluginIds: ReadonlySet<string> = new Set([
  ...BUNDLED_AGENT_BINDINGS.map(({ pluginId }) => pluginId),
  ...officialNativeClients.map(({ pluginId }) => pluginId),
  codexV2CanaryPluginId,
  claudeV2CanaryPluginId,
  openCodeV2CanaryRole.pluginId,
]);

export function matchesOfficialAgentCatalog(
  client: Pick<(typeof officialNativeClients)[number], 'catalogId' | 'packageName'>,
  source: PluginPackageProvenance | undefined,
) {
  return (
    source?.kind === 'catalog' && source.catalogId === client.catalogId && source.packageName === client.packageName
  );
}
