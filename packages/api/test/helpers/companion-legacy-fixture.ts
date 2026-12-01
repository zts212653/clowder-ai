import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONCIERGE_CONFIG_DEFAULTS, catRegistry } from '@cat-cafe/shared';
import type { ConfigurationField } from '@clowder-ai/plugin-contract';
import { getRoster, loadCatConfig, toAllCatConfigs } from '../../src/config/cat-config-loader.js';
import { MemoryConciergeConfigStore } from '../../src/domains/concierge/ConciergeConfigStore.js';
import { MemoryPluginInventoryStore } from '../../src/domains/plugin/host-inventory/stores.js';
import { HostPluginConfigurationService } from '../../src/domains/plugin/manager/plugin-manager-configuration.js';
import { PluginManagerService } from '../../src/domains/plugin/manager/plugin-manager-service.js';

export const LEGACY_OWNER = 'legacy-preferences-owner';
export const COMPANION_ID = 'official.companion';
export const LEGACY_FIELDS = [
  { key: 'dutyCatProfileId', label: 'Member', kind: 'member', required: false },
  { key: 'displayName', label: 'Name', kind: 'string', required: false, default: '猫猫球' },
  { key: 'personaTone', label: 'Tone', kind: 'string', required: false, default: '温暖、简短' },
  {
    key: 'proactivePolicy',
    label: 'Policy',
    kind: 'select',
    required: false,
    default: 'quiet-badge',
    options: [
      { value: 'ambient', label: 'Ambient' },
      { value: 'quiet-badge', label: 'Quiet' },
    ],
  },
  { key: 'behaviorEnabled', label: 'Behavior', kind: 'boolean', required: false, default: true },
  {
    key: 'skin',
    label: 'Skin',
    kind: 'select',
    required: false,
    default: 'xianxian-codex',
    options: ['xianxian-codex', 'ragdoll-v1', 'yanyan-codex'].map((value) => ({ value, label: value })),
  },
  { key: 'ballSize', label: 'Size', kind: 'number', required: false, default: 72 },
] as const;

export async function legacyFixture(
  t: TestContext,
  pluginId = COMPANION_ID,
  fields: readonly ConfigurationField[] = LEGACY_FIELDS,
) {
  const template = loadCatConfig(fileURLToPath(new URL('../../../../cat-template.json', import.meta.url)));
  const cats = Object.values(toAllCatConfigs(template));
  for (const cat of cats) if (!catRegistry.has(cat.id)) catRegistry.register(cat.id, cat);
  getRoster(template);
  const duty = cats.find((cat) => cat.clientId === 'openai' && cat.provider !== 'openai-chatgpt-pro');
  if (!duty) throw new Error('The fixture requires an actual native roster member');
  const projectRoot = mkdtempSync(join(tmpdir(), 'f317-legacy-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  const packageDigest = `sha512-${createHash('sha512').update(pluginId).digest('base64')}`;
  const manifest = {
    pluginId,
    version: '0.1.0-alpha.41',
    contractVersion: '0.1.0',
    name: 'Legacy test',
    features: [{ id: 'companion', name: 'Companion', resources: [], capabilities: [] }],
    runtime: { transport: 'stdio', entrypoint: 'dist/entrypoint.js' },
    configuration: fields,
  };
  const inventory = new MemoryPluginInventoryStore({
    schemaVersion: 1,
    packages: [
      {
        packageDigest,
        pluginId,
        version: manifest.version,
        contractVersion: manifest.contractVersion,
        manifest,
        signalSchemas: {},
        packageState: 'installed',
        verifiedAt: 1,
        updatedAt: 1,
      },
    ],
    instances: [
      {
        pluginInstanceId: 'legacy-companion',
        pluginId,
        packageDigest,
        lifecycleState: 'installed',
        configReadiness: 'ready',
        activationState: 'disabled',
        runtimeState: 'stopped',
        lifecycleRevision: 1,
        installedAt: 1,
        updatedAt: 1,
      },
    ],
  });
  const store = new MemoryConciergeConfigStore();
  const reads: string[] = [];
  const preferences = {
    ownerUserId: LEGACY_OWNER,
    read: async () => {
      reads.push(LEGACY_OWNER);
      return store.getPersisted(LEGACY_OWNER);
    },
  };
  const configuration = new HostPluginConfigurationService({
    projectRoot,
    inventory,
    threads: { get: async () => null },
    companionPreferences: preferences,
  });
  const catalog = {
    candidates: [
      {
        catalogId: 'companion-fixture',
        pluginId,
        packageName: '@clowder-ai/companion',
        version: manifest.version,
        packageDigest,
        displayName: manifest.name,
        description: 'Legacy settings fixture',
        publisher: 'Fixture',
        ownerAuthRequired: false,
        capabilities: [],
      },
    ],
    status: 'fresh' as const,
    refreshedAt: 1,
  };
  const manager = new PluginManagerService({
    inventory,
    configuration,
    catalog: { snapshot: async () => catalog, localSnapshot: async () => catalog },
    installedPackages: { list: async () => [] },
  });
  const saved = {
    ...CONCIERGE_CONFIG_DEFAULTS,
    dutyCatProfileId: duty.id,
    displayName: '原来的猫',
    personaTone: '保留我的语气',
    proactivePolicy: 'ambient' as const,
    skin: 'ragdoll-v1' as const,
    ballSize: 89,
    behaviorEnabled: false,
  };
  return {
    projectRoot,
    inventory,
    store,
    configuration,
    manager,
    saved,
    reads,
    preferences,
    manifest,
    packageDigest,
    template,
  };
}
