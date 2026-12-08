import type { CatCafeConfig } from '@cat-cafe/shared';
import {
  collectRuntimeIdentityOccupancy,
  isRecord,
  resolveVariantCatId,
  resolveVariantMentionPatterns,
} from './role-catalog-records.js';
import {
  isTemplateBreedBackfillAllowed,
  isTemplateVariantBackfillAllowed,
  normalizeMentionAlias,
} from './template-variant-backfill.js';
import { isTemplateVariantTombstoned } from './template-variant-tombstones.js';

function hasTombstonedTemplateBreedVariant(
  catalog: Record<string, unknown>,
  templateBreed: Record<string, unknown>,
): boolean {
  const breedId = typeof templateBreed.id === 'string' ? templateBreed.id : undefined;
  const breedCatId = typeof templateBreed.catId === 'string' ? templateBreed.catId : undefined;
  const variants = Array.isArray(templateBreed.variants) ? (templateBreed.variants as unknown[]) : [];
  if (!breedId) return false;

  for (const variant of variants) {
    if (!isRecord(variant)) continue;
    if (typeof variant.id !== 'string') continue;
    const catId = resolveVariantCatId({ catId: breedCatId }, variant);
    if (!catId) continue;
    if (isTemplateVariantTombstoned(catalog, { breedId, variantId: variant.id, catId })) return true;
  }
  return false;
}

export function addTemplateBreeds(next: CatCafeConfig, template: CatCafeConfig): string[] {
  const nextBreeds = next.breeds as unknown as Record<string, unknown>[];
  const existingBreedIds = new Set(
    nextBreeds.map((breed) => breed.id).filter((id): id is string => typeof id === 'string'),
  );
  const templateRoster =
    template.version === 2 ? (template.roster as unknown as Record<string, unknown>) : ({} as Record<string, unknown>);
  const nextRoster =
    next.version === 2 ? (next.roster as unknown as Record<string, unknown>) : ({} as Record<string, unknown>);
  const occupancy = collectRuntimeIdentityOccupancy(nextBreeds);
  const backfilledCatIds: string[] = [];

  for (const templateBreed of template.breeds as unknown as Record<string, unknown>[]) {
    if (typeof templateBreed.id !== 'string') continue;
    if (typeof templateBreed.catId !== 'string') continue;
    if (existingBreedIds.has(templateBreed.id)) continue;
    if (hasTombstonedTemplateBreedVariant(next as unknown as Record<string, unknown>, templateBreed)) continue;

    const templateBreedOccupancy = collectRuntimeIdentityOccupancy([templateBreed]);
    const templateBreedCatIds = [...templateBreedOccupancy.catIds];
    const templateBreedAliases = [...templateBreedOccupancy.mentionAliases];
    if (
      !isTemplateBreedBackfillAllowed(
        {
          breedId: templateBreed.id,
          catId: templateBreed.catId,
          catIds: templateBreedCatIds,
          mentionPatterns: templateBreedAliases,
        },
        occupancy,
      )
    ) {
      continue;
    }

    nextBreeds.push(structuredClone(templateBreed));
    existingBreedIds.add(templateBreed.id);
    for (const catId of templateBreedCatIds) {
      occupancy.catIds.add(catId);
      backfilledCatIds.push(catId);
      if (next.version === 2 && !nextRoster[catId] && templateRoster[catId]) {
        nextRoster[catId] = structuredClone(templateRoster[catId]);
      }
    }
    for (const alias of templateBreedAliases) occupancy.mentionAliases.add(alias);
  }

  return backfilledCatIds;
}

export function addTemplateVariants(next: CatCafeConfig, template: CatCafeConfig): string[] {
  const templateBreeds = new Map<string, Record<string, unknown>>();
  for (const breed of template.breeds as unknown as Record<string, unknown>[]) {
    if (typeof breed.id === 'string') templateBreeds.set(breed.id, breed);
  }

  const templateRoster =
    template.version === 2 ? (template.roster as unknown as Record<string, unknown>) : ({} as Record<string, unknown>);
  const nextRoster =
    next.version === 2 ? (next.roster as unknown as Record<string, unknown>) : ({} as Record<string, unknown>);
  const occupancy = collectRuntimeIdentityOccupancy(next.breeds as unknown as Record<string, unknown>[]);
  const backfilledCatIds: string[] = [];

  for (const breed of next.breeds as unknown as Record<string, unknown>[]) {
    if (typeof breed.id !== 'string') continue;
    const templateBreed = templateBreeds.get(breed.id);
    if (!templateBreed) continue;

    const variants = Array.isArray(breed.variants) ? (breed.variants as unknown[]) : [];
    const templateVariants = Array.isArray(templateBreed.variants) ? (templateBreed.variants as unknown[]) : [];
    const existingVariantIds = new Set(
      variants
        .filter((variant): variant is Record<string, unknown> => isRecord(variant))
        .map((variant) => variant.id)
        .filter((id): id is string => typeof id === 'string'),
    );

    for (const templateVariantUnknown of templateVariants) {
      if (!isRecord(templateVariantUnknown)) continue;
      if (typeof templateVariantUnknown.id !== 'string') continue;
      if (existingVariantIds.has(templateVariantUnknown.id)) continue;

      const catId = resolveVariantCatId(templateBreed, templateVariantUnknown);
      const mentionPatterns = catId ? resolveVariantMentionPatterns(templateBreed, templateVariantUnknown, catId) : [];
      if (
        !catId ||
        !isTemplateVariantBackfillAllowed(
          {
            breedId: breed.id,
            variantId: templateVariantUnknown.id,
            catId,
            mentionPatterns,
          },
          occupancy,
        )
      ) {
        continue;
      }
      if (
        isTemplateVariantTombstoned(next as unknown as Record<string, unknown>, {
          breedId: breed.id,
          variantId: templateVariantUnknown.id,
          catId,
        })
      ) {
        continue;
      }

      variants.push(structuredClone(templateVariantUnknown));
      existingVariantIds.add(templateVariantUnknown.id);
      occupancy.catIds.add(catId);
      backfilledCatIds.push(catId);
      for (const pattern of mentionPatterns) {
        const normalized = normalizeMentionAlias(pattern);
        if (normalized) occupancy.mentionAliases.add(normalized);
      }

      if (next.version === 2 && catId && !nextRoster[catId] && templateRoster[catId]) {
        nextRoster[catId] = structuredClone(templateRoster[catId]);
      }
    }

    if (!Array.isArray(breed.variants) && variants.length > 0) {
      breed.variants = variants;
    }
  }

  return backfilledCatIds;
}
