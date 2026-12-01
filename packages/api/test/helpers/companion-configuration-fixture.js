import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPANION_PLUGIN_ID, readCompanionSettings } from '../../dist/domains/concierge/companion-settings.js';
import { validateValue } from '../../dist/domains/plugin/manager/plugin-configuration-write.js';
import { HostPluginConfigurationService } from '../../dist/domains/plugin/manager/plugin-manager-configuration.js';
import { writePluginConfig } from '../../dist/domains/plugin/plugin-config-store.js';

/** official.companion's declared configuration (plugin.yaml), as the installed package carries it. */
export const COMPANION_CONFIGURATION = [
  { key: 'dutyCatProfileId', label: '回复的成员', kind: 'member', required: false },
  { key: 'displayName', label: '名称', kind: 'string', required: false, default: '猫猫球' },
  { key: 'personaTone', label: '人设基调', kind: 'string', required: false, default: '温暖、简短、不啰嗦' },
  {
    key: 'proactivePolicy',
    label: '主动性策略',
    kind: 'select',
    required: false,
    default: 'quiet-badge',
    options: [
      { value: 'ambient', label: '仅环境感知' },
      { value: 'quiet-badge', label: '安静徽章' },
    ],
  },
  { key: 'behaviorEnabled', label: '猫猫自主活动', kind: 'boolean', required: false, default: true },
  {
    key: 'skin',
    label: '皮肤',
    kind: 'select',
    required: false,
    default: 'xianxian-codex',
    options: ['xianxian-codex', 'yanyan-codex', 'ragdoll-v1', 'yarn-ball'].map((value) => ({ value, label: value })),
  },
  { key: 'ballSize', label: '大小', kind: 'number', required: false, default: 72 },
];

/** The companion settings the manifest defaults produce, for fixtures that serve the Host's settings view. */
export const COMPANION_DEFAULTS = Object.fromEntries(
  COMPANION_CONFIGURATION.filter((field) => field.default !== undefined).map((field) => [field.key, field.default]),
);

/** The real Host configuration service over an installed official.companion with its declared fields. */
export function companionConfigurationFixture(initial = {}, ownerPreferences) {
  const projectRoot = mkdtempSync(join(tmpdir(), 'companion-configuration-'));
  const record = { packageDigest: 'digest', manifest: { configuration: COMPANION_CONFIGURATION } };
  const configuration = new HostPluginConfigurationService({
    projectRoot,
    ...(ownerPreferences
      ? {
          companionPreferences: {
            ownerUserId: ownerPreferences.ownerUserId,
            read: () => ownerPreferences.store.getPersisted(ownerPreferences.ownerUserId),
          },
        }
      : {}),
    threads: { get: async () => null },
    inventory: {
      readCurrentAuthority: async (pluginId) =>
        pluginId === COMPANION_PLUGIN_ID
          ? {
              instance: {
                pluginId,
                pluginInstanceId: 'companion-instance',
                lifecycleState: 'installed',
                packageDigest: 'digest',
              },
              packageRecord: record,
            }
          : undefined,
    },
  });
  const set = (values) =>
    writePluginConfig(
      projectRoot,
      COMPANION_PLUGIN_ID,
      Object.entries(values).map(([name, value]) => ({ name, value: value == null ? null : String(value) })),
    );
  set(initial);
  return {
    projectRoot,
    configuration,
    set,
    read: async (readerUserId) => {
      const userId = readerUserId ?? ownerPreferences?.ownerUserId;
      const saved = ownerPreferences ? await ownerPreferences.store.get(userId) : undefined;
      return readCompanionSettings(configuration, saved, userId);
    },
    /** The plugin manager detail and configuration save the config page uses, validated per declared field. */
    register(app) {
      const path = `/api/plugin-manager/plugins/${COMPANION_PLUGIN_ID}`;
      app.get(path, async () => ({
        plugin: { lifecycleRevision: 1, configFields: COMPANION_CONFIGURATION.map(({ key }) => ({ key })) },
      }));
      app.post(`${path}/contributions/configuration`, async (request, reply) => {
        const { updates } = request.body;
        try {
          for (const update of updates)
            validateValue(
              COMPANION_CONFIGURATION.find((field) => field.key === update.key),
              update.value,
            );
        } catch (error) {
          return reply.code(400).send({ error: error.message, code: 'INVALID_CONFIGURATION' });
        }
        writePluginConfig(
          projectRoot,
          COMPANION_PLUGIN_ID,
          updates.map(({ key, value }) => ({ name: key, value })),
        );
        return { pluginId: COMPANION_PLUGIN_ID, pluginInstanceId: 'companion-instance' };
      });
    },
  };
}

/**
 * The published companion packages (0.1.0-alpha.13 and alpha.25) declare no configuration at all, so their plugin
 * detail lists no fields: every companion setting is still the owner's saved preference.
 */
export function registerUndeclaredCompanionPlugin(app) {
  app.get(`/api/plugin-manager/plugins/${COMPANION_PLUGIN_ID}`, async () => ({
    plugin: { lifecycleRevision: 1, configFields: [] },
  }));
}
