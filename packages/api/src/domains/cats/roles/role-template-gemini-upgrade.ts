import type { CatCafeConfig } from '@cat-cafe/shared';
import {
  GEMINI35_CAT_ID,
  GEMINI35_LEGACY_NAMES,
  GEMINI35_LEGACY_ROLE_DESCRIPTIONS,
  GEMINI35_LEGACY_VARIANT_LABELS,
} from '../../../config/agy-gemini-models.js';
import {
  isRecord,
  readStringArray,
  resolveVariantCatId,
  resolveVariantMentionPatterns,
} from './role-catalog-records.js';
import { normalizeMentionAlias } from './template-variant-backfill.js';

const GEMINI35_OLD_MENTION_ALIASES = new Set(
  ['@gemini35', '@gemini-35', '@gemini3.5', '@flash', '@暹罗flash', '@暹罗gemini35']
    .map(normalizeMentionAlias)
    .filter((alias): alias is string => !!alias),
);

const GEMINI35_ALIASES_MOVED_TO_GEMINI38 = new Set(
  ['@gemini38', '@gemini-38', '@gemini3.8', '@flash', '@暹罗flash', '@暹罗gemini38']
    .map(normalizeMentionAlias)
    .filter((alias): alias is string => !!alias),
);

function isGemini35Breed(breed: Record<string, unknown>): boolean {
  if (breed.catId === GEMINI35_CAT_ID) return true;
  const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
  return variants.some((variant) => resolveVariantCatId(breed, variant) === GEMINI35_CAT_ID);
}

function collectMentionAliasesExcludingBreed(
  breeds: Record<string, unknown>[],
  excludedBreed: Record<string, unknown>,
): Set<string> {
  const aliases = new Set<string>();
  for (const breed of breeds) {
    if (breed === excludedBreed) continue;
    for (const pattern of readStringArray(breed.mentionPatterns)) {
      const normalized = normalizeMentionAlias(pattern);
      if (normalized) aliases.add(normalized);
    }
    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    for (const variant of variants) {
      const catId = resolveVariantCatId(breed, variant);
      if (!catId) continue;
      for (const pattern of resolveVariantMentionPatterns(breed, variant, catId)) {
        const normalized = normalizeMentionAlias(pattern);
        if (normalized) aliases.add(normalized);
      }
    }
  }
  return aliases;
}

function collectMentionAliasesForBreed(breed: Record<string, unknown>): Set<string> {
  const aliases = new Set<string>();
  for (const pattern of readStringArray(breed.mentionPatterns)) {
    const normalized = normalizeMentionAlias(pattern);
    if (normalized) aliases.add(normalized);
  }
  const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
  for (const variant of variants) {
    const catId = resolveVariantCatId(breed, variant);
    if (!catId) continue;
    for (const pattern of resolveVariantMentionPatterns(breed, variant, catId)) {
      const normalized = normalizeMentionAlias(pattern);
      if (normalized) aliases.add(normalized);
    }
  }
  return aliases;
}

export function syncGemini35TemplateUpgrade(next: CatCafeConfig, template: CatCafeConfig): boolean {
  const templateBreed = (template.breeds as unknown as Record<string, unknown>[]).find(isGemini35Breed);
  if (!templateBreed) return false;
  const templateVariants = Array.isArray(templateBreed.variants)
    ? (templateBreed.variants as Record<string, unknown>[])
    : [];

  const nextBreeds = next.breeds as unknown as Record<string, unknown>[];
  let dirty = false;

  if (next.version === 2 && template.version === 2) {
    const nextRoster = next.roster as unknown as Record<string, unknown>;
    const templateRoster = template.roster as unknown as Record<string, unknown>;
    const currentEntry = isRecord(nextRoster[GEMINI35_CAT_ID]) ? nextRoster[GEMINI35_CAT_ID] : {};
    const templateEntry = isRecord(templateRoster[GEMINI35_CAT_ID]) ? templateRoster[GEMINI35_CAT_ID] : undefined;
    if (templateEntry && currentEntry.available !== false) {
      nextRoster[GEMINI35_CAT_ID] = { ...templateEntry, ...currentEntry, available: false };
      dirty = true;
    }
  }

  for (const breed of nextBreeds) {
    if (!isGemini35Breed(breed)) continue;

    if (
      typeof breed.name === 'string' &&
      GEMINI35_LEGACY_NAMES.has(breed.name) &&
      typeof templateBreed.name === 'string'
    ) {
      breed.name = templateBreed.name;
      dirty = true;
    }
    if (
      typeof breed.roleDescription === 'string' &&
      GEMINI35_LEGACY_ROLE_DESCRIPTIONS.has(breed.roleDescription) &&
      typeof templateBreed.roleDescription === 'string'
    ) {
      breed.roleDescription = templateBreed.roleDescription;
      dirty = true;
    }

    const currentBreedPatterns = readStringArray(breed.mentionPatterns);
    const breedPatterns = currentBreedPatterns.filter(
      (pattern) => !GEMINI35_ALIASES_MOVED_TO_GEMINI38.has(normalizeMentionAlias(pattern)),
    );
    if (breedPatterns.length !== currentBreedPatterns.length) {
      breed.mentionPatterns = breedPatterns;
      dirty = true;
    }
    const existingAliases = collectMentionAliasesForBreed(breed);
    const occupiedAliases = collectMentionAliasesExcludingBreed(nextBreeds, breed);
    let patternsDirty = false;
    for (const pattern of readStringArray(templateBreed.mentionPatterns)) {
      const normalized = normalizeMentionAlias(pattern);
      if (
        !normalized ||
        GEMINI35_OLD_MENTION_ALIASES.has(normalized) ||
        existingAliases.has(normalized) ||
        occupiedAliases.has(normalized)
      ) {
        continue;
      }
      breedPatterns.push(pattern);
      existingAliases.add(normalized);
      patternsDirty = true;
      dirty = true;
    }
    if (patternsDirty) breed.mentionPatterns = breedPatterns;

    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    for (const variant of variants) {
      if (resolveVariantCatId(breed, variant) !== GEMINI35_CAT_ID) continue;
      const templateVariant =
        templateVariants.find((candidate) => candidate.id === variant.id) ??
        templateVariants.find((candidate) => resolveVariantCatId(templateBreed, candidate) === GEMINI35_CAT_ID);
      if (
        typeof variant.variantLabel === 'string' &&
        GEMINI35_LEGACY_VARIANT_LABELS.has(variant.variantLabel) &&
        templateVariant &&
        typeof templateVariant.variantLabel === 'string'
      ) {
        variant.variantLabel = templateVariant.variantLabel;
        dirty = true;
      }
    }
  }

  return dirty;
}
