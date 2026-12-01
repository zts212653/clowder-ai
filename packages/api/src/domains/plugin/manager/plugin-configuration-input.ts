import type { CompanionPreferencesSource } from '../../concierge/companion-legacy-configuration.js';
import { companionStoredConfiguration } from '../../concierge/companion-legacy-configuration.js';
import { COMPANION_PLUGIN_ID } from '../../concierge/companion-settings.js';
import { effectivePluginConfigurationValue } from './plugin-configuration-values.js';
import type { ContractConfigurationField } from './plugin-manager-field-projection.js';

/** The settings view needs clear tombstones; the stop fence needs the plugin's own selection source. */
export type PluginConfigurationReadPurpose = 'companion-settings' | 'plugin-configuration';

export async function resolvePluginActionInput(
  pluginId: string,
  fields: readonly ContractConfigurationField[],
  persisted: Readonly<Record<string, string | null>>,
  source: CompanionPreferencesSource | undefined,
  readerUserId: string | undefined,
  purpose: PluginConfigurationReadPurpose | undefined,
): Promise<Readonly<Record<string, unknown>>> {
  const stored = await companionStoredConfiguration(
    pluginId,
    fields,
    persisted,
    purpose === 'plugin-configuration' ? undefined : source,
    readerUserId,
  );
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.kind === 'secret') continue;
    const value = effectivePluginConfigurationValue(field, stored[field.key]);
    if (value !== undefined) values[field.key] = value;
    // Private Host projections distinguish a cleared member from an undeclared legacy field.
    else if (
      purpose !== undefined &&
      pluginId === COMPANION_PLUGIN_ID &&
      field.kind === 'member' &&
      field.key === 'dutyCatProfileId' &&
      Object.hasOwn(persisted, field.key)
    )
      values[field.key] = null;
  }
  return values;
}
