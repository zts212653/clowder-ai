/**
 * Backward-compatible migration for display-only ACP client profile fields that
 * older builds persisted in an inventory snapshot before the profile schema
 * removed them.
 *
 * The allowlist is deliberately explicit and narrow:
 * - Only these exact keys are stripped, and only from the display-only
 *   `agentClientMetadata` objects (`catalog.defaultClient`, `catalog.presets[*]`,
 *   `catalog.clients[*]`).
 * - Every execution/permission field (`command`, `startupArgs`, `bootstrapRoot`,
 *   `mcpWhitelist`, `permissionPolicy`) and every package authority field keeps its
 *   strict validation. Unknown display fields are not stripped here; they degrade
 *   that single record at read time instead.
 * - The migration is pure and idempotent: it returns a copy, never mutates input,
 *   and reports no change once the fields are already gone.
 */

/** Removed display-only profile fields that older snapshots may still contain. */
export const REMOVED_AGENT_CLIENT_DISPLAY_FIELDS = ['spawnInProjectRoot'] as const;

export type RemovedAgentClientDisplayField = (typeof REMOVED_AGENT_CLIENT_DISPLAY_FIELDS)[number];

export interface LegacyDisplayMigrationResult {
  /** Migrated copy of the input; the input itself is never mutated. */
  readonly value: unknown;
  /** True when at least one allowlisted field was removed. */
  readonly changed: boolean;
  readonly removedFields: readonly RemovedAgentClientDisplayField[];
}

const removedFieldNames: ReadonlySet<string> = new Set(REMOVED_AGENT_CLIENT_DISPLAY_FIELDS);
const unchanged = (value: unknown): LegacyDisplayMigrationResult => ({ value, changed: false, removedFields: [] });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripRemovedFields(value: unknown): {
  readonly value: unknown;
  readonly removedFields: RemovedAgentClientDisplayField[];
} {
  if (!isRecord(value)) return { value, removedFields: [] };
  const removedFields: RemovedAgentClientDisplayField[] = [];
  const kept: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (removedFieldNames.has(key)) {
      removedFields.push(key as RemovedAgentClientDisplayField);
      continue;
    }
    kept[key] = entry;
  }
  return removedFields.length ? { value: kept, removedFields } : { value, removedFields: [] };
}

/** Strips allowlisted display fields from one `agentClientMetadata` value. */
export function migrateLegacyAgentClientMetadata(value: unknown): LegacyDisplayMigrationResult {
  if (!isRecord(value) || !isRecord(value.catalog)) return unchanged(value);
  const catalog = value.catalog;
  const removedFields: RemovedAgentClientDisplayField[] = [];
  const migratedCatalog: Record<string, unknown> = { ...catalog };

  const defaultClient = stripRemovedFields(catalog.defaultClient);
  if (defaultClient.removedFields.length) {
    migratedCatalog.defaultClient = defaultClient.value;
    removedFields.push(...defaultClient.removedFields);
  }
  for (const collection of ['presets', 'clients'] as const) {
    const entries = catalog[collection];
    if (!Array.isArray(entries)) continue;
    const migratedEntries = entries.map((entry) => stripRemovedFields(entry));
    if (!migratedEntries.some((entry) => entry.removedFields.length)) continue;
    migratedCatalog[collection] = migratedEntries.map((entry) => entry.value);
    for (const entry of migratedEntries) removedFields.push(...entry.removedFields);
  }
  if (!removedFields.length) return unchanged(value);
  return {
    value: { ...value, catalog: migratedCatalog },
    changed: true,
    removedFields: [...new Set(removedFields)],
  };
}

/** Strips allowlisted display fields from a stored package record value. */
export function migrateLegacyPackageDisplayMetadata(value: unknown): LegacyDisplayMigrationResult {
  if (!isRecord(value)) return unchanged(value);
  const metadata = migrateLegacyAgentClientMetadata(value.agentClientMetadata);
  if (!metadata.changed) return unchanged(value);
  return {
    value: { ...value, agentClientMetadata: metadata.value },
    changed: true,
    removedFields: metadata.removedFields,
  };
}

/** Strips allowlisted display fields from every package of a raw inventory snapshot. */
export function migrateLegacyPluginInventorySnapshot(value: unknown): LegacyDisplayMigrationResult {
  if (!isRecord(value) || !Array.isArray(value.packages)) return unchanged(value);
  const removedFields = new Set<RemovedAgentClientDisplayField>();
  let changed = false;
  const packages = value.packages.map((entry) => {
    const migration = migrateLegacyPackageDisplayMetadata(entry);
    if (!migration.changed) return entry;
    changed = true;
    for (const field of migration.removedFields) removedFields.add(field);
    return migration.value;
  });
  if (!changed) return unchanged(value);
  return { value: { ...value, packages }, changed: true, removedFields: [...removedFields] };
}
