import type { CatBreed, CatCafeConfig, CatCarrier, CatVariant, CliConfig } from '@cat-cafe/shared';
import type { AcpVariantConfig } from '@clowder-ai/agent-contract';

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type StoredVariant = Omit<Writable<CatVariant>, 'cli'> & {
  cli?: Writable<CliConfig> & { carrier?: 'exec_json' | 'app_server' };
  transport?: CatCarrier;
  acp?: AcpVariantConfig | null;
  agentProviderUnbound?: boolean;
};
export type StoredBreed = Omit<Writable<CatBreed>, 'variants'> & { variants: StoredVariant[] };
type StoredCatalog<T = CatCafeConfig> = T extends CatCafeConfig
  ? Omit<Writable<T>, 'breeds'> & { breeds: StoredBreed[] }
  : never;

export function editableCatalog(current: CatCafeConfig): StoredCatalog {
  return structuredClone(current) as StoredCatalog;
}

interface BreedVariantLocation {
  breedIndex: number;
  variantIndex: number;
  breed: StoredBreed;
  variant: StoredVariant;
  resolvedCatId: string;
  isDefaultVariant: boolean;
}

export function normalizeMentionPatterns(_catId: string, mentionPatterns: readonly string[]): string[] {
  const values = mentionPatterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => (pattern.startsWith('@') ? pattern : `@${pattern}`));
  return Array.from(new Set(values));
}

export function normalizeRestrictions(restrictions: readonly string[]): string[] {
  return Array.from(new Set(restrictions.map((item) => item.trim()).filter((item) => item.length > 0)));
}

export function findBreedVariant(catalog: StoredCatalog, catId: string): BreedVariantLocation | null {
  for (const [breedIndex, breed] of catalog.breeds.entries()) {
    for (const [variantIndex, variant] of breed.variants.entries()) {
      const resolvedCatId = variant.catId ?? breed.catId;
      if (resolvedCatId !== catId) continue;
      return {
        breedIndex,
        variantIndex,
        breed,
        variant,
        resolvedCatId,
        isDefaultVariant: variant.id === breed.defaultVariantId,
      };
    }
  }
  return null;
}

export function buildDefaultRuntimeRosterEntry(
  catId: string,
  family: string,
  displayName: string,
  available: boolean,
): { family: string; roles: string[]; lead: false; available: boolean; evaluation: string } {
  return {
    family,
    roles: ['assistant'],
    lead: false,
    available,
    evaluation: `${displayName} runtime member`,
  };
}
