import { catRegistry } from '@cat-cafe/shared';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import type { IConciergeConfigStore } from '../../ConciergeConfigStore.js';
import { COMPANION_SETTING_KEYS, type ReadCompanionSettings } from '../../companion-settings.js';
import { liveSelectable } from '../live-companion-selection.js';

/**
 * What is in effect for this owner: the companion's settings (its plugin configuration, falling back to the saved
 * record while the installed package declares none) laid over the owner's stored runtime choices. Both native
 * readers, the Host bridge's movement admission and the scene host's duty cat, read this one join.
 */
export async function readEffectiveCompanionConfig(
  store: IConciergeConfigStore,
  readSettings: ReadCompanionSettings | undefined,
  userId: string,
) {
  return { ...(await store.get(userId)), ...(await readSettings?.(userId)) };
}

/** Read the companion's plugin configuration, the owner's runtime choices and the current roster; no writes. */
export async function readCompanionSettingsSource(
  store: IConciergeConfigStore,
  readSettings: ReadCompanionSettings | undefined,
  userId: string,
) {
  const effective = await readEffectiveCompanionConfig(store, readSettings, userId);
  // Only the settings and the two runtime choices the Host reads leave this view; an older owner record's other
  // fields (enabled, muted, ball position, ...) are not companion settings and are not offered.
  const config = {
    ...Object.fromEntries(COMPANION_SETTING_KEYS.map((key) => [key, effective[key]])),
    ...(effective.householdReadsAllowed === undefined
      ? {}
      : { householdReadsAllowed: effective.householdReadsAllowed }),
    ...(effective.appAssistEnabled === undefined ? {} : { appAssistEnabled: effective.appAssistEnabled }),
  } as Pick<typeof effective, (typeof COMPANION_SETTING_KEYS)[number] | 'householdReadsAllowed' | 'appAssistEnabled'>;
  const cats = Object.values(catRegistry.getAllConfigs());
  const availableCats = cats.filter((cat) => isCatAvailable(cat.id));
  const canSelect = (catId: string): boolean => liveSelectable(catId, availableCats);
  return {
    status: 'available' as const,
    config,
    companions: cats.map((cat) => ({
      catProfileId: cat.id,
      displayName: cat.nickname?.trim() || cat.displayName,
      available: canSelect(cat.id),
    })),
    selectedCompanionStatus: canSelect(config.dutyCatProfileId) ? ('available' as const) : ('unavailable' as const),
  };
}
