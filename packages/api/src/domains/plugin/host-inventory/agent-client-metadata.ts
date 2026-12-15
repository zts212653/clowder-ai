import { z } from 'zod';
import { agentClientProfileSchema } from '../../cats/services/agents/session-contract/plugin-agent-provider.js';

/** Display metadata from admitted bytes, never an execution authority. */
export const agentClientMetadataSchema = z
  .union([
    z.strictObject({
      catalog: z.strictObject({
        configurationKey: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9._-]{0,127}$/)
          .nullable(),
        presets: z.array(agentClientProfileSchema).max(16),
        clients: z.array(agentClientProfileSchema.pick({ id: true, name: true }).partial({ name: true })).max(32),
        defaultClient: agentClientProfileSchema.extend({ name: z.string().min(1) }).optional(),
      }),
    }),
    z.strictObject({ error: z.string().min(1).max(512) }),
  ])
  .nullable();

export type PluginAgentClientMetadata = z.infer<typeof agentClientMetadataSchema>;

/**
 * Removed launch fields that older installed packages copied into display metadata.
 * This list is the complete migration surface: any other unknown field stays strict.
 * The metadata carries no version of its own, so the presence of these exact legacy
 * profile keys gates the migration.
 */
export const LEGACY_AGENT_CLIENT_PROFILE_FIELDS = ['spawnInProjectRoot'] as const;

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripLegacyProfileFields(profile: unknown): { value: unknown; changed: boolean } {
  if (!plainRecord(profile)) return { value: profile, changed: false };
  let changed = false;
  let copy: Record<string, unknown> | undefined;
  for (const field of LEGACY_AGENT_CLIENT_PROFILE_FIELDS) {
    if (!Object.hasOwn(profile, field)) continue;
    copy ??= { ...profile };
    delete copy[field];
    changed = true;
  }
  return changed && copy ? { value: copy, changed: true } : { value: profile, changed: false };
}

/** Explicit display-metadata migration: strip only known removed profile fields. */
export function migrateLegacyAgentClientMetadata(value: unknown): { value: unknown; changed: boolean } {
  if (!plainRecord(value) || !plainRecord(value.catalog)) return { value, changed: false };
  let changed = false;
  const catalog: Record<string, unknown> = { ...value.catalog };
  for (const field of ['presets', 'clients'] as const) {
    const list = catalog[field];
    if (!Array.isArray(list)) continue;
    let listChanged = false;
    const next = list.map((entry) => {
      const migrated = stripLegacyProfileFields(entry);
      if (migrated.changed) {
        listChanged = true;
        changed = true;
      }
      return migrated.value;
    });
    if (listChanged) catalog[field] = next;
  }
  if (Object.hasOwn(catalog, 'defaultClient')) {
    const migrated = stripLegacyProfileFields(catalog.defaultClient);
    if (migrated.changed) {
      changed = true;
      catalog.defaultClient = migrated.value;
    }
  }
  return changed ? { value: { ...value, catalog }, changed: true } : { value, changed: false };
}

/** Migrate a persisted package record's display metadata before strict validation. */
export function migrateLegacyPackageRecord(value: unknown): { value: unknown; changed: boolean } {
  if (!plainRecord(value) || !Object.hasOwn(value, 'agentClientMetadata')) return { value, changed: false };
  const migrated = migrateLegacyAgentClientMetadata(value.agentClientMetadata);
  if (!migrated.changed) return { value, changed: false };
  return { value: { ...value, agentClientMetadata: migrated.value }, changed: true };
}
