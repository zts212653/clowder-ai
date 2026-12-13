import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostOfficialPluginCatalog } from '../../../dist/domains/plugin/manager/host-official-catalog.js';
import {
  parseInitialPluginSelection,
  prepareInitialPluginInstallation,
} from '../../../dist/domains/plugin/manager/initial-plugin-installation.js';
import {
  loadMachinePluginCatalog,
  MachineOfficialPluginCatalog,
} from '../../../dist/domains/plugin/manager/machine-catalog-provider.js';
import { projectPluginManagerCatalogCandidate } from '../../../dist/domains/plugin/manager/plugin-manager-projection.js';

const pluginId = 'test.platform-plugin';
const selection = { schemaVersion: 1, plugins: [{ pluginId, enabled: true, platforms: ['darwin'] }] };
const entry = {
  catalogId: pluginId,
  pluginId,
  packageName: '@test/platform-plugin',
  version: '1.0.0',
  packageDigest: 'test-digest',
};

for (const platform of ['win32', 'darwin', 'linux']) {
  test(`initial installation filters by ${platform} before looking up the release`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'initial-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const installs = [];
    const ready = await prepareInitialPluginInstallation({
      statePath: join(directory, 'initial.json'),
      platform,
      inventory: {
        hasRecords: async () => false,
        read: { instances: { list: async () => [], get: async () => ({ lifecycleState: 'installed' }) } },
      },
      catalog: {
        snapshot: async () => ({ status: 'fresh', entries: platform === 'darwin' ? [entry] : [] }),
      },
      installer: {
        installFromSnapshot: async (_snapshot, catalogId) => {
          installs.push(catalogId);
          return { pluginInstanceId: 'test-instance' };
        },
      },
      loadSelection: async () => selection,
      activate: async () => {},
      onFailure: (_pluginId, error) => {
        throw error;
      },
    });
    await ready.activate();
    assert.deepEqual(installs, platform === 'darwin' ? [pluginId] : []);
  });
}

test('initial selection accepts legacy rows and rejects invalid platform declarations', () => {
  assert.deepEqual(parseInitialPluginSelection({ schemaVersion: 1, plugins: [{ pluginId, enabled: true }] }).plugins, [
    { pluginId, enabled: true },
  ]);
  for (const platforms of [[], ['macOS'], 'darwin', ['darwin', 'darwin']]) {
    assert.throws(() =>
      parseInitialPluginSelection({
        ...selection,
        plugins: [{ ...selection.plugins[0], platforms }],
      }),
    );
  }
});

test('taxonomy enriches bundled and registry discovery without authorizing releases', async () => {
  const raw = {
    plugins: [
      {
        pluginId,
        name: 'Test',
        description: 'Test plugin',
        icon: 'test',
        publisher: { name: 'Test' },
        keywords: ['platform'],
        versions: [
          {
            version: entry.version,
            artifact: {
              packageName: entry.packageName,
              integrity: entry.packageDigest,
              tarballUrl: 'https://example.com/plugin.tgz',
            },
          },
        ],
      },
    ],
  };
  const taxonomy = {
    schemaVersion: '1',
    categories: ['core', 'workspace', 'connector', 'agent', 'media', 'other'],
    plugins: {
      'test.malformed': null,
      'test.future-category': {
        category: 'future',
        setupLevel: 'zero-config',
        capabilityTags: ['panel'],
        platforms: ['darwin'],
        summaryZh: '未来分类面板',
      },
      [pluginId]: {
        category: 'other',
        setupLevel: 'zero-config',
        capabilityTags: ['panel'],
        platforms: ['darwin'],
        summaryZh: '查看测试面板',
      },
      'test.invalid-platform': {
        category: 'other',
        setupLevel: 'zero-config',
        capabilityTags: ['panel'],
        platforms: ['invalid'],
        summaryZh: '无效平台面板',
      },
    },
  };
  const row = raw.plugins[0];
  for (const id of Object.keys(taxonomy.plugins).filter((id) => id !== pluginId)) {
    raw.plugins.push({ ...row, pluginId: id });
  }
  for (const bundled of [true, false]) {
    const catalog = new MachineOfficialPluginCatalog({
      loadCatalog: async () => raw,
      validateCatalog: (catalog) => ({ valid: true, catalog }),
      loadTaxonomy: async () => (bundled ? { ...taxonomy, categories: [...taxonomy.categories, 'future'] } : taxonomy),
      ...(bundled ? { bundledEntries: [{ ...entry, distribution: 'bundled', archiveUrl: 'builtin://test' }] } : {}),
    });
    const snapshot = await catalog.snapshot();
    assert.equal(snapshot.status, 'fresh');
    assert.deepEqual(snapshot.entries.find((item) => item.pluginId === pluginId)?.keywords, ['platform']);
    assert.deepEqual(snapshot.entries.find((item) => item.pluginId === pluginId)?.taxonomy, taxonomy.plugins[pluginId]);
    for (const item of snapshot.entries.filter((item) => item.pluginId !== pluginId)) {
      assert.equal(item.taxonomy, undefined, item.pluginId);
    }
  }
  const catalog = new MachineOfficialPluginCatalog({
    loadCatalog: async () => raw,
    validateCatalog: (catalog) => ({ valid: true, catalog }),
    loadTaxonomy: async () => ({ ...taxonomy, schemaVersion: 'invalid' }),
  });
  const snapshot = await catalog.snapshot();
  assert.equal(snapshot.status, 'fresh');
  assert.deepEqual(snapshot.entries.find((item) => item.pluginId === pluginId)?.keywords, ['platform']);
  assert.ok(snapshot.entries.every((item) => item.taxonomy === undefined));
});

test('official cold start and failed catalog refresh classify the platform bundles after taxonomy returns 404', async () => {
  const catalog = createHostOfficialPluginCatalog(
    async () => {
      throw new Error('Offline catalog');
    },
    () =>
      loadMachinePluginCatalog('https://example.test/taxonomy.json', {
        fetchFn: async () => new Response(null, { status: 404 }),
      }),
  );
  const cold = catalog.localSnapshot();
  assert.equal(cold.status, 'bootstrap');
  const bundled = cold.entries.filter((entry) => entry.bundledFormat === 'archive');
  if (process.platform === 'win32' && process.arch === 'x64') {
    assert.equal(bundled.length, 15);
  } else {
    assert.equal(bundled.length, 8);
  }
  assert.ok(!bundled.some((entry) => entry.pluginId === 'official.rsi-lab-portal'));
  assert.deepEqual(
    bundled.filter((entry) => !entry.taxonomy).map((entry) => entry.pluginId),
    [],
  );
  const engines = bundled.filter((entry) => entry.taxonomy?.category === 'agent');
  assert.equal(engines.length, 8);
  assert.ok(engines.some((entry) => entry.pluginId === 'official.agent-codeagent'));
  const offline = await catalog.snapshot();
  assert.equal(offline.status, 'degraded');
  assert.deepEqual(offline.entries, cold.entries);
});

test('remote taxonomy overrides valid rows and retains the fallback on invalid rows and failed refreshes', async () => {
  const bundledRow = { ...entry, distribution: 'bundled', archiveUrl: 'builtin://test' };
  const registryId = 'test.registry-only';
  const fallbackRow = {
    category: 'agent',
    setupLevel: 'requires-cli',
    capabilityTags: ['panel'],
    platforms: ['darwin'],
    summaryZh: '本地分类',
  };
  const onlineRow = { ...fallbackRow, category: 'workspace', summaryZh: '在线分类' };
  const fallbackTaxonomy = {
    schemaVersion: '1',
    plugins: { [pluginId]: fallbackRow, [registryId]: fallbackRow },
  };
  let offline = false;
  const catalog = new MachineOfficialPluginCatalog({
    bundledEntries: [bundledRow],
    fallbackTaxonomy,
    loadCatalog: async () => {
      if (offline) throw new Error('Offline catalog');
      return {
        plugins: [
          {
            pluginId: registryId,
            name: 'Registry',
            description: 'Registry',
            icon: 'test',
            publisher: { name: 'Test' },
            versions: [
              {
                version: '1.0.0',
                artifact: {
                  packageName: '@test/registry',
                  integrity: 'registry-digest',
                  tarballUrl: 'https://example.test/registry.tgz',
                },
              },
            ],
          },
        ],
      };
    },
    validateCatalog: (catalog) => ({ valid: true, catalog }),
    loadTaxonomy: async () => {
      if (offline) throw new Error('Offline taxonomy');
      return {
        schemaVersion: '1',
        plugins: { [pluginId]: onlineRow, [registryId]: { ...fallbackRow, platforms: ['future'] } },
      };
    },
  });
  assert.deepEqual(catalog.localSnapshot().entries[0].taxonomy, fallbackRow);
  const online = await catalog.snapshot();
  assert.equal(online.status, 'fresh');
  assert.deepEqual(
    online.entries.map(({ taxonomy }) => taxonomy),
    [onlineRow, fallbackRow],
  );
  offline = true;
  const degraded = await catalog.snapshot();
  assert.equal(degraded.status, 'degraded');
  assert.deepEqual(
    degraded.entries.map(({ taxonomy }) => taxonomy),
    [fallbackRow, fallbackRow],
  );
  assert.deepEqual(catalog.localSnapshot().entries, degraded.entries);
  const registry = degraded.entries.find((item) => item.pluginId === registryId);
  assert.ok(registry);
  const projected = projectPluginManagerCatalogCandidate(
    { ...registry, displayName: 'Registry', ownerAuthRequired: false },
    { schemaVersion: 1, packages: [], instances: [] },
  );
  assert.equal(projected.platformSupported, process.platform === 'darwin');
  assert.equal(projected.actions.install, process.platform === 'darwin');
});
