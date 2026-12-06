/**
 * ContextAssembler — F237 Phase 2-B
 *
 * Gathers all inputs needed by hook resolvers into a typed AssemblerInput.
 * In P2-B, this translates existing InvocationContext + StaticIdentityOptions
 * into the pipeline's centralized data bag. In P2-C, the assembler will
 * replace scattered route-layer queries directly.
 *
 * Why centralize IO: hooks that query stores directly become impossible to
 * test, trace, or mock. By gathering all inputs upfront:
 * 1. Testability — unit test any hook with synthetic AssemblerInput
 * 2. Trace completeness — trace records show which inputs were present
 * 3. Performance — one round of queries per stage, not per hook
 */

import type {
  CatConfig,
  CatConfigSnapshot,
  CatId,
  CompiledPackBlocks,
  DirectMessageInfo,
  TeammateSnapshot,
} from '@cat-cafe/shared';
import { catRegistry } from '@cat-cafe/shared';
import { getCatModel } from '../../config/cat-models.js';

// ---------------------------------------------------------------------------
// Config snapshot builder
// ---------------------------------------------------------------------------

function toConfigSnapshot(config: CatConfig): CatConfigSnapshot {
  return {
    displayName: config.displayName,
    nickname: config.nickname,
    name: config.name,
    roleDescription: config.roleDescription,
    personality: config.personality,
    defaultModel: config.defaultModel,
    variantLabel: config.variantLabel,
    isDefaultVariant: config.isDefaultVariant,
    mentionPatterns: config.mentionPatterns,
    restrictions: config.restrictions,
    caution: config.caution ?? undefined,
    clientId: config.clientId,
    breedId: config.breedId,
    teamStrengths: config.teamStrengths,
  };
}

function resolveModel(catId: string, config: CatConfig): string {
  try {
    return getCatModel(catId);
  } catch {
    return config.defaultModel ?? 'unknown';
  }
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
};

function formatHandleFreeLabel(catId: string, config: CatConfig | undefined): string {
  if (!config) return catId;
  const variantPart = config.variantLabel ? ` ${config.variantLabel}` : '';
  return `${config.displayName}${variantPart}(${catId})`;
}

// ---------------------------------------------------------------------------
// Direct message resolution
// ---------------------------------------------------------------------------

function resolveDirectMessage(
  from: CatId | undefined,
  currentCatId: string,
  currentDisplayName: string,
): DirectMessageInfo | null {
  if (!from || from === currentCatId) return null;
  const fromConfig = catRegistry.tryGet(from as string)?.config;
  if (!fromConfig) {
    // Legacy fallback: raw catId as label, 'unknown' model.
    // D2 still fires so the receiving cat knows who sent the message;
    // D3 (same-breed warning) skipped because we can't determine breed.
    return {
      fromCatId: from as string,
      fromLabel: from as string,
      fromModel: 'unknown',
      fromDisplayName: from as string,
      fromVariantLabel: undefined,
      isSameBreed: false,
    };
  }
  return {
    fromCatId: from as string,
    fromLabel: formatHandleFreeLabel(from as string, fromConfig),
    fromModel: resolveModel(from as string, fromConfig),
    fromDisplayName: fromConfig.displayName,
    fromVariantLabel: fromConfig.variantLabel,
    isSameBreed: fromConfig.displayName === currentDisplayName,
  };
}

// ---------------------------------------------------------------------------
// Teammates resolution
// ---------------------------------------------------------------------------

function resolveTeammates(teammateIds: readonly CatId[]): TeammateSnapshot[] {
  const result: TeammateSnapshot[] = [];
  for (const id of teammateIds) {
    const config = catRegistry.tryGet(id as string)?.config;
    if (!config) continue;
    const snapshot: TeammateSnapshot = {
      id: id as string,
      displayName: config.displayName,
      name: config.name,
      roleDescription: config.roleDescription,
    };
    if (config.nickname) snapshot.nickname = config.nickname;
    result.push(snapshot);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Always-on docs formatting
// ---------------------------------------------------------------------------

function formatAlwaysOnDocs(docs: readonly { title: string; summary: string }[]): string {
  return docs.map((doc) => `### ${doc.title}\n\n${doc.summary}`).join('\n\n');
}

// ---------------------------------------------------------------------------
// Pack blocks extraction
// ---------------------------------------------------------------------------

function extractPackBlocks(blocks: CompiledPackBlocks | null | undefined) {
  return {
    packMasksBlock: blocks?.masksBlock ?? null,
    packWorkflowsBlock: blocks?.workflowsBlock ?? null,
    packGuardrailBlock: blocks?.guardrailBlock ?? null,
    packDefaultsBlock: blocks?.defaultsBlock ?? null,
    packWorldDriverSummary: blocks?.worldDriverSummary ?? null,
  };
}

export {
  extractPackBlocks,
  formatAlwaysOnDocs,
  formatHandleFreeLabel,
  resolveDirectMessage,
  resolveModel,
  resolveTeammates,
  toConfigSnapshot,
  PROVIDER_LABELS,
};
