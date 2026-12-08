import type { CatCafeConfig, CatConfig, RosterEntry } from '@cat-cafe/shared';

import {
  type AgentAccessRoleCard,
  type AgentAccessRoleStore,
  agentAccessRoleProfileSchema,
} from '@clowder-ai/agent-contract';
import { toAllCatConfigs } from './role-projection.js';
import { roleConfigurationRevision } from './write-role.js';

export async function readRoles(
  store: AgentAccessRoleStore,
  projectClient: (cat: CatConfig, explicitProvider: string | null | undefined) => AgentAccessRoleCard['client'],
): Promise<AgentAccessRoleCard[]> {
  const { source, profiles } = await store.readCatalog();
  const catalog = JSON.parse(source) as CatCafeConfig;
  const savedAcpProviders = new Map(
    catalog.breeds.flatMap((breed) =>
      breed.variants.flatMap((variant) => {
        const acp = (variant as { acp?: { agentProvider?: string } }).acp;
        const id = variant.catId ?? breed.catId;
        return id && acp?.agentProvider ? [[id, acp.agentProvider] as const] : [];
      }),
    ),
  );
  return Object.values(toAllCatConfigs(catalog)).map((cat) => {
    const effectiveProfile = profiles?.[cat.id];
    const profile = effectiveProfile ?? agentAccessRoleProfileSchema.parse(cat);
    return {
      ...profile,
      configurationRevision: roleConfigurationRevision(catalog, cat.id, cat),
      ...(effectiveProfile ? { effectiveProfile: true as const } : {}),
      restrictions: [...(profile.restrictions ?? [])],
      client: projectClient(
        cat,
        cat.agentProvider === undefined && cat.carrier === 'acp' ? savedAcpProviders.get(cat.id) : cat.agentProvider,
      ),
    };
  });
}

export function projectRoleCard(cat: CatConfig, roster: RosterEntry | null, revision?: string) {
  return {
    id: cat.id,
    name: cat.name,
    displayName: cat.displayName,
    nickname: cat.nickname,
    avatar: cat.avatar,
    ...(cat.banner ? { banner: cat.banner } : {}),
    color: cat.color,
    mentionPatterns: cat.mentionPatterns,
    breedId: cat.breedId,
    relationshipKey: cat.relationshipKey,
    accountRef: cat.accountRef,
    accountBindingMode: cat.accountBindingMode,
    configurationSource: cat.configurationSource,
    agentProvider: cat.agentProvider,
    configurationRevision: revision,
    clientId: cat.clientId,
    defaultModel: cat.defaultModel,
    carrier: cat.carrier,
    roleDescription: cat.roleDescription,
    personality: cat.personality,
    identitySources: cat.identitySources,
    teamStrengths: cat.teamStrengths,
    caution: cat.caution,
    restrictions: cat.restrictions ? [...cat.restrictions] : [],
    strengths: cat.strengths,
    sessionChain: cat.sessionChain,
    voiceConfig: cat.voiceConfig,
    provider: cat.provider,
    variantLabel: cat.variantLabel ?? undefined,
    isDefaultVariant: cat.isDefaultVariant ?? undefined,
    breedDisplayName: cat.breedDisplayName ?? undefined,
    executionApproval: cat.executionApproval,
    mcpSupport: cat.mcpSupport,
    roster: roster
      ? {
          family: roster.family,
          roles: [...roster.roles],
          lead: roster.lead,
          available: roster.available,
          evaluation: roster.evaluation,
        }
      : null,
  };
}
