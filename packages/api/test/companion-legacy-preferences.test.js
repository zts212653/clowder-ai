import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { readLegacyCompanionConfig } from '../dist/domains/concierge/legacy-companion-config.js';
import { HostPluginConfigurationService } from '../dist/domains/plugin/manager/plugin-manager-configuration.js';
import { writePluginConfig } from '../dist/domains/plugin/plugin-config-store.js';

it('reads old Companion preferences only for the requesting user and gives plugin writes precedence', async () => {
  const pluginId = 'official.companion';
  const projectRoot = await mkdtemp(join(tmpdir(), 'cat-cafe-companion-legacy-'));
  const configuration = new HostPluginConfigurationService({
    projectRoot,
    inventory: {
      async readCurrentAuthority() {
        return {
          instance: {},
          packageRecord: {
            manifest: {
              configuration: [
                { key: 'dutyCatProfileId', label: 'Member', kind: 'member', required: false },
                {
                  key: 'skin',
                  label: 'Skin',
                  kind: 'select',
                  required: false,
                  default: 'xianxian-codex',
                  options: [
                    { value: 'xianxian-codex', label: 'Default' },
                    { value: 'yanyan-codex', label: 'Legacy' },
                  ],
                },
                { key: 'ballSize', label: 'Size', kind: 'number', required: false, default: '72' },
              ],
            },
          },
        };
      },
    },
    legacyCompanionConfig: async (userId) =>
      userId === 'legacy-owner' ? { dutyCatProfileId: 'removed-member', skin: 'yanyan-codex', ballSize: '104' } : {},
  });
  const fields = async (userId, id = pluginId) =>
    Object.fromEntries((await configuration.fields(id, userId)).map((field) => [field.key, field.currentValue]));
  const defaults = { dutyCatProfileId: null, skin: 'xianxian-codex', ballSize: '72' };
  assert.deepEqual(await fields('legacy-owner'), {
    dutyCatProfileId: 'removed-member',
    skin: 'yanyan-codex',
    ballSize: '104',
  });
  assert.deepEqual(await fields('other-user'), defaults);
  assert.deepEqual(await fields('legacy-owner', 'test.other-plugin'), defaults);
  assert.equal((await configuration.readActionInput(pluginId, 'legacy-owner')).skin, 'yanyan-codex');
  writePluginConfig(projectRoot, pluginId, [
    { name: 'skin', value: 'xianxian-codex' },
    { name: 'ballSize', value: null },
  ]);
  assert.deepEqual(await fields('legacy-owner'), {
    dutyCatProfileId: 'removed-member',
    skin: 'xianxian-codex',
    ballSize: '72',
  });
});

it('reads the seven v0.14.1 settings from the legacy Redis key without exposing runtime state', async () => {
  const oldPreferences = {
    dutyCatProfileId: 'removed-member',
    displayName: 'Saved Ball',
    personaTone: 'Saved tone',
    proactivePolicy: 'quiet-badge',
    behaviorEnabled: false,
    skin: 'ragdoll-v1',
    ballSize: 104,
  };
  const redis = {
    async get(key) {
      return key === 'concierge:config:legacy-owner'
        ? JSON.stringify({ ...oldPreferences, muted: true, ballPosition: { x: 13, y: 27 } })
        : null;
    },
  };

  assert.deepEqual(
    await readLegacyCompanionConfig(redis, 'legacy-owner'),
    Object.fromEntries(Object.entries(oldPreferences).map(([key, value]) => [key, String(value)])),
  );
  assert.deepEqual(await readLegacyCompanionConfig(redis, 'fresh-owner'), {});
});
