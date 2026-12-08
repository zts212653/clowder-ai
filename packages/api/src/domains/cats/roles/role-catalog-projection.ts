import type { CatCafeConfig, RosterEntry } from '@cat-cafe/shared';
import { isUserSelectedCatalog, USER_SELECTED_INITIALIZATION } from './cat-catalog-initialization.js';
import {
  migrateCatalogVariants,
  repairLegacyNativeToolIdentities,
  stripLegacySourceField,
} from './role-catalog-compatibility.js';
import { collectRuntimeIdentityOccupancy } from './role-catalog-records.js';
import { addTemplateBreeds, addTemplateVariants } from './role-template-enrollment.js';
import { syncGemini35TemplateUpgrade } from './role-template-gemini-upgrade.js';
import { repairKnownVoiceRefTexts } from './voice-ref-text-repair.js';

export { repairLegacyNativeToolIdentities };

const OWNER_ROSTER_KEY = 'owner';

function buildOwnerRosterEntry(): RosterEntry {
  return {
    family: 'owner',
    roles: ['owner'],
    lead: false,
    available: true,
    evaluation: 'co-creator',
  };
}

function createEmptyRuntimeCatalog(template: CatCafeConfig): CatCafeConfig {
  const ownerEntry = buildOwnerRosterEntry();
  if ('roster' in template) {
    return {
      ...template,
      breeds: [],
      roster: { [OWNER_ROSTER_KEY]: ownerEntry },
    };
  }
  return {
    ...template,
    breeds: [],
  };
}

/** Ensure the owner entry exists in an existing catalog. Returns true if backfilled. */
function ensureOwnerInRoster(catalog: CatCafeConfig): boolean {
  if (!('roster' in catalog)) return false;
  const roster = catalog.roster as Record<string, unknown>;
  if (roster[OWNER_ROSTER_KEY]) return false;
  roster[OWNER_ROSTER_KEY] = buildOwnerRosterEntry();
  return true;
}

/**
 * Project old catalog data in memory. Callers can withhold template additions
 * until a Host commit can carry forward inherited MCP policy.
 */
export function projectRoleCatalog(storedSource: string | null, template: CatCafeConfig | null, backfill: boolean) {
  if (storedSource === null) {
    if (template === null) throw new Error('Agent role catalog template is not available');
    const { catalog } = migrateCatalogVariants(template);
    return {
      source: `${JSON.stringify({ ...createEmptyRuntimeCatalog(catalog), memberInitialization: USER_SELECTED_INITIALIZATION }, null, 2)}\n`,
      backfilledCatIds: [],
      existingCatIds: new Set<string>(),
    };
  }
  const original = JSON.parse(storedSource) as CatCafeConfig;
  const standaloneBreedIds = backfill && template ? new Set(template.breeds.map((breed) => breed.id)) : undefined;
  const migrated = migrateCatalogVariants(original, standaloneBreedIds);
  let { catalog } = migrated;
  let dirty = stripLegacySourceField(catalog) || migrated.dirty;
  const voiceRepair = repairKnownVoiceRefTexts(JSON.stringify(catalog));
  if (voiceRepair !== null) {
    catalog = JSON.parse(voiceRepair) as CatCafeConfig;
    dirty = true;
  }
  dirty = ensureOwnerInRoster(catalog) || dirty;
  const existingCatIds = collectRuntimeIdentityOccupancy(catalog.breeds as unknown as Record<string, unknown>[]).catIds;
  const backfilledCatIds: string[] = [];
  if (template && !isUserSelectedCatalog(catalog)) {
    if (backfill) backfilledCatIds.push(...addTemplateBreeds(catalog, template));
    dirty = syncGemini35TemplateUpgrade(catalog, template) || dirty;
    if (backfill) backfilledCatIds.push(...addTemplateVariants(catalog, template));
  }
  dirty = repairLegacyNativeToolIdentities(catalog as unknown as { breeds: Record<string, unknown>[] }) || dirty;
  return {
    source: dirty || backfilledCatIds.length > 0 ? `${JSON.stringify(catalog, null, 2)}\n` : storedSource,
    backfilledCatIds,
    existingCatIds,
  };
}
