import { BALL_SIZE_MAX, BALL_SIZE_MIN } from '@cat-cafe/shared';
import type { ConfigurationField } from '@clowder-ai/plugin-contract';
import { COMPANION_PLUGIN_ID, COMPANION_SETTING_KEYS } from './companion-settings.js';

/** Bound in the owner composition; reads actual stored fields without manufacturing defaults. */
export interface CompanionPreferencesSource {
  readonly ownerUserId: string;
  readonly read: () => Promise<Readonly<Record<string, unknown>> | undefined>;
}

function preferenceField(field: ConfigurationField): boolean {
  return (
    field.kind !== 'secret' && field.kind !== 'operation' && COMPANION_SETTING_KEYS.some((key) => key === field.key)
  );
}

function legacyMember(field: ConfigurationField, value: unknown): string | undefined {
  if (field.kind !== 'member' || typeof value !== 'string' || value.length === 0 || value.length > 200)
    return undefined;
  // A removed member remains a saved selection, but control bytes never form a member ID.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control bytes in stored member identities.
  return /[\x00-\x1f]/.test(value) ? undefined : value;
}

function legacyLine(field: ConfigurationField, value: unknown): string | undefined {
  return field.kind === 'string' &&
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= (field.key === 'displayName' ? 50 : 200) &&
    !/[\r\n]/.test(value)
    ? value
    : undefined;
}

function legacyValue(field: ConfigurationField, value: unknown): string | undefined {
  switch (field.key) {
    case 'dutyCatProfileId':
      return legacyMember(field, value);
    case 'displayName':
    case 'personaTone':
      return legacyLine(field, value);
    case 'behaviorEnabled':
      return field.kind === 'boolean' && typeof value === 'boolean' ? String(value) : undefined;
    case 'ballSize':
      return field.kind === 'number' &&
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= BALL_SIZE_MIN &&
        value <= BALL_SIZE_MAX
        ? String(value)
        : undefined;
    case 'skin':
    case 'proactivePolicy':
      return field.kind === 'select' &&
        typeof value === 'string' &&
        field.options?.some((option) => option.value === value)
        ? value
        : undefined;
    default:
      return undefined;
  }
}

/** Add only missing declared companion fields; explicit values and clear tombstones take precedence. */
export async function companionStoredConfiguration(
  pluginId: string,
  fields: readonly ConfigurationField[],
  persisted: Readonly<Record<string, string | null>>,
  source: CompanionPreferencesSource | undefined,
  readerUserId: string | undefined,
): Promise<Record<string, string>> {
  const stored: Record<string, string> = {};
  for (const [key, value] of Object.entries(persisted)) if (typeof value === 'string') stored[key] = value;
  if (pluginId !== COMPANION_PLUGIN_ID || !source || !source.ownerUserId || readerUserId !== source.ownerUserId)
    return stored;
  const missing = fields.filter((field) => preferenceField(field) && !Object.hasOwn(persisted, field.key));
  if (missing.length === 0) return stored;
  const saved = await source.read();
  if (!saved) return stored;
  for (const field of missing) {
    if (!Object.hasOwn(saved, field.key)) continue;
    const value = legacyValue(field, saved[field.key]);
    if (value !== undefined) stored[field.key] = value;
  }
  return stored;
}
