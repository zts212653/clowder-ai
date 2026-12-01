import { CONCIERGE_CONFIG_DEFAULTS, type ConciergeConfig, catRegistry, clampBallSize } from '@cat-cafe/shared';
import { isCatAvailable } from '../../config/cat-config-loader.js';
import { sliceUnicodeSafe } from '../../utils/unicode-safe-slice.js';
import type { HostPluginConfigurationService } from '../plugin/manager/plugin-manager-configuration.js';
import { liveSelectable } from './live/live-companion-selection.js';

export const COMPANION_PLUGIN_ID = 'official.companion';

/** 猫猫球's owner settings: official.companion's plugin configuration, defaults from its manifest. */
export interface CompanionSettings {
  dutyCatProfileId: string;
  displayName: string;
  personaTone: string;
  proactivePolicy: 'ambient' | 'quiet-badge';
  behaviorEnabled: boolean;
  skin: ConciergeConfig['skin'];
  ballSize: number;
}

export type ReadCompanionSettings = (userId?: string) => Promise<CompanionSettings>;

/** The companion's own settings: the plugin's configuration when its package declares them, else the owner's saved record. */
export const COMPANION_SETTING_KEYS = [
  'dutyCatProfileId',
  'displayName',
  'personaTone',
  'proactivePolicy',
  'behaviorEnabled',
  'skin',
  'ballSize',
] as const satisfies readonly (keyof CompanionSettings)[];

/** The owner's runtime choices: the only fields the ordinary config route still writes. */
export const COMPANION_RUNTIME_FIELDS = ['ballPosition', 'appAssistEnabled', 'householdReadsAllowed'] as const;

/** A member field declares no default; until a current member is chosen, the first available member the
 * companion's live selection accepts answers (the same rule the settings view offers members by). */
function defaultMember(): string {
  const cats = Object.values(catRegistry.getAllConfigs()).filter((cat) => isCatAvailable(cat.id));
  return (cats.find((cat) => liveSelectable(cat.id, cats)) ?? cats[0])?.id ?? '';
}

/** Name and persona tone go into a member's prompt: one line, bounded (50 / 200, as the manifest describes). */
function line(value: string, max: number): string {
  return sliceUnicodeSafe(value.replace(/\s*[\r\n]+\s*/g, ' ').trim(), 0, max);
}

/** The roster member the companion's plugin configuration names, if any; otherwise the saved record decides. */
function pluginDutyMember(values: Readonly<Record<string, unknown>>): string | undefined {
  const duty = values.dutyCatProfileId;
  if (duty === null) return defaultMember();
  return typeof duty === 'string' && catRegistry.has(duty) ? duty : undefined;
}

/** Whether the plugin configuration, not the saved record, decides the duty member right now. */
export async function pluginNamesDutyMember(
  configuration: Pick<HostPluginConfigurationService, 'readActionInput'>,
  readerUserId?: string,
): Promise<boolean> {
  return (
    pluginDutyMember(await configuration.readActionInput(COMPANION_PLUGIN_ID, readerUserId, 'plugin-configuration')) !==
    undefined
  );
}

export async function readCompanionSettings(
  configuration: Pick<HostPluginConfigurationService, 'readActionInput'>,
  saved: ConciergeConfig = { ...CONCIERGE_CONFIG_DEFAULTS, dutyCatProfileId: defaultMember() },
  readerUserId?: string,
): Promise<CompanionSettings> {
  const values = await configuration.readActionInput(COMPANION_PLUGIN_ID, readerUserId, 'companion-settings');
  return {
    dutyCatProfileId: pluginDutyMember(values) ?? saved.dutyCatProfileId,
    displayName: typeof values.displayName === 'string' ? line(values.displayName, 50) : saved.displayName,
    personaTone: typeof values.personaTone === 'string' ? line(values.personaTone, 200) : saved.personaTone,
    proactivePolicy:
      (values.proactivePolicy as CompanionSettings['proactivePolicy'] | undefined) ?? saved.proactivePolicy,
    behaviorEnabled: (values.behaviorEnabled ?? String(saved.behaviorEnabled ?? true)) === 'true',
    skin: (values.skin as CompanionSettings['skin'] | undefined) ?? saved.skin,
    ballSize: clampBallSize(typeof values.ballSize === 'string' ? Number(values.ballSize) : saved.ballSize),
  };
}
