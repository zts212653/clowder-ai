import { normalizeMentionAlias } from './template-variant-backfill.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function resolveVariantCatId(
  breed: Record<string, unknown>,
  variant: Record<string, unknown>,
): string | undefined {
  if (typeof variant.catId === 'string') return variant.catId;
  return typeof breed.catId === 'string' ? breed.catId : undefined;
}

type RuntimeIdentityOccupancy = {
  catIds: Set<string>;
  mentionAliases: Set<string>;
};

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function resolveVariantMentionPatterns(
  breed: Record<string, unknown>,
  variant: Record<string, unknown>,
  catId: string,
): string[] {
  const variantPatterns = readStringArray(variant.mentionPatterns);
  if (variantPatterns.length > 0) return variantPatterns;
  if (variant.id === breed.defaultVariantId) {
    const breedPatterns = readStringArray(breed.mentionPatterns);
    if (breedPatterns.length > 0) return breedPatterns;
  }
  return [`@${catId}`];
}

export function collectRuntimeIdentityOccupancy(breeds: Record<string, unknown>[]): RuntimeIdentityOccupancy {
  const catIds = new Set<string>();
  const mentionAliases = new Set<string>();
  for (const breed of breeds) {
    const breedCatId = typeof breed.catId === 'string' ? breed.catId : undefined;
    if (breedCatId) catIds.add(breedCatId);
    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    for (const variant of variants) {
      const variantCatId = resolveVariantCatId(breed, variant);
      if (!variantCatId) continue;
      catIds.add(variantCatId);
      for (const pattern of resolveVariantMentionPatterns(breed, variant, variantCatId)) {
        const normalized = normalizeMentionAlias(pattern);
        if (normalized) mentionAliases.add(normalized);
      }
    }
  }
  return { catIds, mentionAliases };
}
