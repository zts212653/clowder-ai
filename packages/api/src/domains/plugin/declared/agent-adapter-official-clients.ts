import type { CatConfig } from '@cat-cafe/shared';
import { agentAdapterSessionIdPatternSchema } from '@clowder-ai/agent-contract';
import {
  type SessionImplementationRef,
  sessionImplementationKey,
} from '../../cats/services/agents/session-contract/implementation-registry.js';
import { parsePluginAgentRef } from '../../cats/services/agents/session-contract/plugin-agent-provider.js';
import { BUNDLED_AGENT_BINDINGS } from '../bundled-plugin-definitions.js';
import type { PluginPackageProvenance } from '../host-inventory/types.js';
import { createOfficialAgentBindings } from './agent-adapter/official-agent-bindings.js';

export const officialDshClient = {
  pluginId: 'official.agent-dsh',
  contributionId: 'dsh',
  catalogId: 'official.agent-dsh',
  packageName: '@clowder-ai/agent-dsh',
  command: 'dsh',
} as const;
export const dshDesktopAdapterRef = 'plugin:official.agent-dsh/dsh';
export const agyAdapter = { pluginId: 'official.agent-agy', contributionId: 'agy' } as const;
export const agyAdapterRef = `plugin:${agyAdapter.pluginId}/${agyAdapter.contributionId}` as const;
export const codexAdapter = {
  pluginId: 'official.agent-codex',
  contributionId: 'codex',
  catalogId: 'official.agent-codex',
  packageName: '@clowder-ai/agent-codex',
} as const;
export const codexAdapterRef = 'plugin:official.agent-codex/codex';
const codexAppServerId = 'codex-app-server';
const codexAppServer = BUNDLED_AGENT_BINDINGS.find(
  ({ pluginId }) => pluginId === codexAdapter.pluginId,
)?.contributions.find(({ carriers }) => carriers.includes('app_server'));
export const codexV2OAuthRoleRef =
  codexAppServer?.legacyRefs?.[0] ?? 'plugin:' + codexAdapter.pluginId + '/' + codexAppServerId;
export const codexAppServerClientId = codexAppServer?.clientId;
export const codexAppServerSessionIdPattern = agentAdapterSessionIdPatternSchema
  .optional()
  .parse(codexAppServer?.sessionIdPattern);
export const claudeAdapter = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' } as const;
export const claudeV2CatalogRef = {
  pluginId: claudeAdapter.pluginId,
  contributionId: claudeAdapter.contributionId,
} as const;
export const claudeAdapterRef = `plugin:${claudeAdapter.pluginId}/${claudeAdapter.contributionId}` as const;
export const openCodeAdapter = {
  pluginId: 'official.agent-opencode',
  contributionId: 'opencode',
  catalogId: 'official.agent-opencode',
  packageName: '@clowder-ai/agent-opencode',
  command: 'opencode',
} as const;
export const openCodeRunJsonAdapterRef = `plugin:${openCodeAdapter.pluginId}/opencode-run-json` as const;
export const openCodeAdapterRef = `plugin:${openCodeAdapter.pluginId}/${openCodeAdapter.contributionId}` as const;
export const kimiAdapter = { pluginId: 'official.agent-kimi', contributionId: 'kimi' } as const;
export const kimiAdapterRef = `plugin:${kimiAdapter.pluginId}/${kimiAdapter.contributionId}` as const;

export const officialAgentBindings = createOfficialAgentBindings(BUNDLED_AGENT_BINDINGS);

/** Adapter identity policy for adapters that open a cold session before accepting a Windows Turn. */
export function needsColdStartTurnDeadline(ref: SessionImplementationRef) {
  const key = sessionImplementationKey(ref);
  return key === dshDesktopAdapterRef && officialAgentBindings.metadata(key)?.isFirstParty === true;
}

export const resolveCanonicalFirstPartyPluginRef = officialAgentBindings.implicit;
export const officialFirstPartyPluginMetadata = officialAgentBindings.metadata;

export function matchesRuntimeOfficialAgentProvider(saved: string | null | undefined, historicalRef: string): boolean {
  if (saved === historicalRef) return true;
  const expected = officialAgentBindings.metadata(historicalRef);
  return expected !== undefined && officialAgentBindings.metadata(saved) === expected;
}

/**
 * Match an official adapter contribution by canonical identity AND trusted carrier.
 * Both sides resolve through the admitted binding projection: a raw string equality
 * or a missing carrier never grants official identity.
 */
export function matchesRuntimeOfficialAgentCarrier(
  saved: string | null | undefined,
  officialRef: string,
  carrier: string | null | undefined,
  expectedCarrier: string,
): boolean {
  if (carrier !== expectedCarrier) return false;
  const expected = officialAgentBindings.metadata(officialRef);
  if (!expected || !expected.memberCarriers.includes(expectedCarrier)) return false;
  return officialAgentBindings.metadata(saved) === expected;
}

export type TrustedExecutionCarrier =
  | { readonly ok: true; readonly carrier: string }
  | { readonly ok: false; readonly reason: 'missing' | 'conflict' };

type CarrierSource = Readonly<{ carrier?: string | null }> | null | undefined;

/**
 * Resolve the declared execution carrier from trusted binding sources.
 * Present sources must agree; a missing or conflicting source fails closed.
 * `boundary.carrier === 'undeclared'` is the Host's placeholder for an
 * unreported boundary carrier and does not override an explicit binding.
 */
export function resolveTrustedExecutionCarrier(sources: {
  readonly executionPreferences?: CarrierSource;
  readonly catConfig?: CarrierSource;
  readonly boundary?: CarrierSource;
  readonly resolution?: TrustedExecutionCarrier;
}): TrustedExecutionCarrier {
  const declared: string[] = [];
  if (sources.resolution !== undefined) {
    if (!sources.resolution.ok) return sources.resolution;
    declared.push(sources.resolution.carrier);
  }
  for (const source of [sources.executionPreferences, sources.catConfig]) {
    if (source === undefined) continue;
    if (source === null || typeof source.carrier !== 'string' || source.carrier.trim() === '')
      return { ok: false, reason: 'missing' };
    declared.push(source.carrier);
  }
  const boundaryCarrier = sources.boundary?.carrier;
  if (boundaryCarrier !== undefined && boundaryCarrier !== null) {
    if (typeof boundaryCarrier !== 'string') return { ok: false, reason: 'missing' };
    if (boundaryCarrier.trim() !== '' && boundaryCarrier !== 'undeclared') declared.push(boundaryCarrier);
  }
  if (declared.length === 0) return { ok: false, reason: 'missing' };
  const carrier = declared[0]!;
  return declared.every((value) => value === carrier) ? { ok: true, carrier } : { ok: false, reason: 'conflict' };
}

/** Resolve execution ownership without mutating the saved member or consulting plugin readiness. */
export function resolveRuntimeMemberSessionRef(
  member: Pick<CatConfig, 'clientId' | 'carrier' | 'agentProvider'>,
  legacy?: SessionImplementationRef,
  nested?: unknown,
): SessionImplementationRef | undefined {
  return officialAgentBindings.resolve(member, legacy, nested);
}

export function hasCodexAppServerBinding(member: Parameters<typeof resolveRuntimeMemberSessionRef>[0]) {
  if (member.carrier !== 'app_server') return false;
  const ref = resolveRuntimeMemberSessionRef(member);
  return ref !== undefined && matchesRuntimeOfficialAgentProvider(sessionImplementationKey(ref), codexV2OAuthRoleRef);
}

export const officialNativeClients = [
  {
    ...kimiAdapter,
    catalogId: 'official.agent-kimi',
    packageName: '@clowder-ai/agent-kimi',
    command: 'kimi',
  },
  {
    ...codexAdapter,
    command: 'codex',
  },
  {
    ...claudeAdapter,
    catalogId: 'official.agent-claude-code',
    packageName: '@clowder-ai/agent-claude-code',
    command: 'claude',
  },
  {
    ...agyAdapter,
    catalogId: 'official.agent-agy',
    packageName: '@clowder-ai/agent-agy',
    command: 'agy',
  },
  openCodeAdapter,
  officialDshClient,
] as const;

/** A rejected native archive must never receive a role prompt through the portable Worker path. */
export const nativeSessionPluginIds: ReadonlySet<string> = new Set([
  ...BUNDLED_AGENT_BINDINGS.flatMap(({ pluginId, contributions }) => [
    pluginId,
    ...contributions.flatMap(({ legacyRefs }) =>
      (legacyRefs ?? []).flatMap((ref) => {
        const alias = parsePluginAgentRef(ref);
        return alias ? [alias.pluginId] : [];
      }),
    ),
  ]),
]);

export function matchesOfficialAgentCatalog(
  client: { catalogId: string; packageName: string },
  source: PluginPackageProvenance | undefined,
) {
  return (
    source?.kind === 'catalog' && source.catalogId === client.catalogId && source.packageName === client.packageName
  );
}
