import { backgroundImageUrlSchema, type CatCafeConfig, createCatId } from '@cat-cafe/shared';
import type { RuntimeCatInput } from '@clowder-ai/agent-contract';
import {
  buildDefaultRuntimeRosterEntry,
  editableCatalog,
  findBreedVariant,
  normalizeMentionPatterns,
  normalizeRestrictions,
  type StoredBreed,
} from './role-catalog-mutation.js';
import { toAllCatConfigs } from './role-projection.js';
import { addTemplateVariantTombstone, type TemplateVariantTombstoneInput } from './template-variant-tombstones.js';

export type { RuntimeCatInput, RuntimeCatUpdate } from '@clowder-ai/agent-contract';
export { planRoleUpdate } from './role-update.js';

function createBreedFromInput(input: RuntimeCatInput): StoredBreed {
  const variantId = `${input.catId}-default`;
  return {
    id: input.breedId?.trim() || input.catId,
    catId: createCatId(input.catId),
    name: input.name,
    displayName: input.displayName,
    ...(input.nickname != null && input.nickname.trim().length > 0 ? { nickname: input.nickname.trim() } : {}),
    avatar: input.avatar,
    color: input.color,
    mentionPatterns: normalizeMentionPatterns(input.catId, input.mentionPatterns),
    roleDescription: input.roleDescription,
    defaultVariantId: variantId,
    ...(input.sessionChain !== undefined ? { features: { sessionChain: input.sessionChain } } : {}),
    variants: [
      {
        id: variantId,
        ...(input.banner ? { banner: input.banner } : {}),
        clientId: input.clientId,
        ...(input.creationReceipt ? { creationReceipt: input.creationReceipt } : {}),
        ...(input.configurationSource ? { configurationSource: input.configurationSource } : {}),
        ...(input.agentProvider !== undefined ? { agentProvider: input.agentProvider } : {}),
        ...(input.agentProvider === null ? { agentProviderUnbound: true } : {}),
        carrier: input.carrier,
        ...(input.variantLabel != null && input.variantLabel.trim().length > 0
          ? { variantLabel: input.variantLabel.trim() }
          : {}),
        defaultModel: input.defaultModel,
        ...(input.executionApproval ? { executionApproval: input.executionApproval } : {}),
        mcpSupport: input.mcpSupport,
        ...(input.env ? { env: { ...input.env } } : {}),
        // F247 KD-17: omit cli for cloud-only cats (Remote MCP, no local dispatch).
        ...(input.cli ? { cli: input.cli } : {}),
        ...(input.accountRef != null && input.accountRef.trim().length > 0
          ? { accountRef: input.accountRef.trim() }
          : {}),
        ...(input.commandArgs && input.commandArgs.length > 0 ? { commandArgs: input.commandArgs } : {}),
        ...(input.cliConfigArgs && input.cliConfigArgs.length > 0 ? { cliConfigArgs: input.cliConfigArgs } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.contextWindow != null ? { contextWindow: input.contextWindow } : {}),
        ...(input.voiceConfig !== undefined ? { voiceConfig: input.voiceConfig } : {}),
        ...(input.personality != null && input.personality.trim().length > 0 ? { personality: input.personality } : {}),
        ...(input.teamStrengths != null && input.teamStrengths.trim().length > 0
          ? { teamStrengths: input.teamStrengths.trim() }
          : {}),
        ...(input.caution !== undefined
          ? { caution: input.caution && input.caution.trim().length > 0 ? input.caution.trim() : null }
          : {}),
        ...(input.restrictions !== undefined ? { restrictions: normalizeRestrictions(input.restrictions) } : {}),
        ...(input.strengths ? { strengths: input.strengths } : {}),
        ...(input.acp ? { acp: input.acp } : {}),
        ...(input.agyProfile ? { agyProfile: input.agyProfile } : {}),
      },
    ],
  };
}

export function planRoleCreation(readCurrent: () => CatCafeConfig, input: RuntimeCatInput): CatCafeConfig {
  if (input.banner !== undefined) backgroundImageUrlSchema.parse(input.banner);
  const catalog = editableCatalog(readCurrent());
  if (findBreedVariant(catalog, input.catId)) {
    throw new Error(`Cat "${input.catId}" already exists in runtime catalog`);
  }
  const nextBreed = createBreedFromInput(input);
  const targetBreedId = input.breedId?.trim();
  if (targetBreedId && targetBreedId !== input.catId) {
    const targetBreed = catalog.breeds.find((breed: { id: string }) => breed.id === targetBreedId);
    if (!targetBreed) throw new Error(`Unknown breedId "${targetBreedId}"; choose an existing breed`);
    const variant = nextBreed.variants[0];
    if (targetBreed.variants.some((member: { id: string }) => member.id === variant.id)) {
      throw new Error(`Variant "${variant.id}" already exists in breed "${targetBreedId}"`);
    }
    targetBreed.variants.push({
      ...variant,
      catId: input.catId,
      relationshipKey: input.catId,
      name: input.name,
      displayName: input.displayName,
      nickname: input.nickname?.trim() || null,
      avatar: input.avatar,
      color: input.color,
      mentionPatterns: normalizeMentionPatterns(input.catId, input.mentionPatterns),
      roleDescription: input.roleDescription,
      ...(input.sessionChain !== undefined ? { sessionChain: input.sessionChain } : {}),
    });
  } else {
    if (catalog.breeds.some((breed: { id: string }) => breed.id === nextBreed.id)) {
      throw new Error(`Breed "${nextBreed.id}" already exists in runtime catalog`);
    }
    catalog.breeds = [...catalog.breeds, nextBreed];
  }
  if (catalog.version === 2) {
    catalog.roster = {
      ...catalog.roster,
      [input.catId]: buildDefaultRuntimeRosterEntry(input.catId, targetBreedId || input.catId, input.displayName, true),
    };
  }
  return catalog as CatCafeConfig;
}

export function planRoleDeletion(
  current: CatCafeConfig,
  catId: string,
  templateVariantTombstoneInput: TemplateVariantTombstoneInput | null,
): CatCafeConfig {
  const catalog = editableCatalog(current);
  const located = findBreedVariant(catalog, catId);
  if (!located) {
    throw new Error(`Cat "${catId}" not found in runtime catalog`);
  }

  const breed = catalog.breeds[located.breedIndex];
  if (breed.variants.length === 1) {
    catalog.breeds = catalog.breeds.filter((_: unknown, index: number) => index !== located.breedIndex);
  } else {
    breed.variants = breed.variants.filter((_: unknown, index: number) => index !== located.variantIndex);
    if (located.isDefaultVariant) {
      breed.defaultVariantId = breed.variants[0]?.id ?? breed.defaultVariantId;
    }
  }

  if (catalog.version === 2 && catId in catalog.roster) {
    const nextRoster = { ...catalog.roster };
    delete nextRoster[catId];
    catalog.roster = nextRoster;
  }

  if (templateVariantTombstoneInput) {
    addTemplateVariantTombstone(catalog as Record<string, unknown>, templateVariantTombstoneInput);
  }

  return catalog as CatCafeConfig;
}

export function assertUniqueMentionAliases(catalog: CatCafeConfig): void {
  const aliasHolders = new Map<string, string>();
  for (const [catId, config] of Object.entries(toAllCatConfigs(catalog))) {
    for (const mentionPattern of config.mentionPatterns) {
      const trimmed = mentionPattern.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      const holder = aliasHolders.get(key);
      if (holder && holder !== catId) {
        throw new Error(`mention alias "${trimmed}" is already used by cat "${holder}"`);
      }
      aliasHolders.set(key, catId);
    }
  }

  const coCreatorMentionPatterns = catalog.version === 2 ? (catalog.coCreator?.mentionPatterns ?? []) : [];
  for (const mentionPattern of coCreatorMentionPatterns) {
    const trimmed = mentionPattern.trim();
    if (!trimmed) continue;
    const holder = aliasHolders.get(trimmed.toLowerCase());
    if (holder) {
      throw new Error(`co-creator mention alias "${trimmed}" conflicts with cat "${holder}"`);
    }
  }
}
