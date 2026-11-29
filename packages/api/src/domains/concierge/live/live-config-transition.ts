import type { ConciergeConfig } from '@cat-cafe/shared';
import type { IConciergeConfigStore } from '../ConciergeConfigStore.js';
import type { LiveCompanionSessions } from './LiveCompanionSessions.js';

export class ConfigurationReadFailedError extends Error {
  constructor() {
    super('Configuration read failed');
  }
}

/** A failed source read proves that this phase has issued no storage write. */
export async function readConfigurationForChange(
  store: IConciergeConfigStore,
  userId: string,
): Promise<ConciergeConfig> {
  try {
    return await store.get(userId);
  } catch {
    throw new ConfigurationReadFailedError();
  }
}

/** The same Host composition is consumed by routes and isolated contract tests. */
export function createLiveConfigChange(options: {
  store: IConciergeConfigStore;
  sessions: LiveCompanionSessions;
  ownerUserId: string;
  /** True while the companion's plugin configuration names the duty member; unknown counts as the saved record. */
  pluginNamesDuty?(userId: string): Promise<boolean>;
  revokeMedia(): Promise<void>;
}) {
  return <T>(
    userId: string,
    save: () => Promise<T>,
    patch: Readonly<Record<string, unknown>>,
    onStopped?: () => void,
  ): Promise<T> =>
    options.sessions.withOwnerPreferenceChange(
      userId,
      save,
      async () => {
        const existing = await readConfigurationForChange(options.store, userId);
        const savedRecordDecidesDuty =
          !('dutyCatProfileId' in patch) || !(await options.pluginNamesDuty?.(userId).catch(() => false));
        if (!requiresLiveConfigStop(existing, patch, savedRecordDecidesDuty)) return false;
        // Another user's settings cannot revoke the installing owner's body.
        if (userId === options.ownerUserId) await options.revokeMedia();
      },
      onStopped,
    );
}

/**
 * A changed household-read grant ends this call, and so does a changed duty member while the saved record is what
 * decides it (the installed package declares no settings). Once the plugin configuration names the member, that
 * configuration's own save restarts the companion and a saved-record change does not alter the effective member.
 */
export function requiresLiveConfigStop(
  existing: ConciergeConfig,
  patch: Readonly<Record<string, unknown>>,
  savedRecordDecidesDuty = true,
): boolean {
  return (
    ('householdReadsAllowed' in patch && patch.householdReadsAllowed !== (existing.householdReadsAllowed !== false)) ||
    (savedRecordDecidesDuty && 'dutyCatProfileId' in patch && patch.dutyCatProfileId !== existing.dutyCatProfileId)
  );
}
