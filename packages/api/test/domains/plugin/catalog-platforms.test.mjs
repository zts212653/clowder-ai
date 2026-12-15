import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import featureReceipt from '../../../dist/domains/plugin/bundled-feature-archive-inputs.json' with { type: 'json' };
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

const bundledAgentIds = [
  'official.agent-a2a',
  'official.agent-agy',
  'official.agent-claude-code',
  'official.agent-codeagent',
  'official.agent-codex',
  'official.agent-dsh',
  'official.agent-kimi',
  'official.agent-opencode',
];
const publicFeatureIds = [
  'official.feedback',
  'dev.clowder.genoffice-docx',
  'official.github-operations',
  'official.memory',
  'official.quick-phrases',
  'official.storage-governance',
  'official.paas-easter-egg',
];
const internFeatureIds = ['official.feedback-intern', ...publicFeatureIds.slice(1)];
const apiRoot = fileURLToPath(new URL('../../..', import.meta.url));
const sourceDefinitionsUrl = new URL('../../../src/domains/plugin/bundled-plugin-definitions.ts', import.meta.url).href;
const sourceDefinitionsProbe = `
const { BUNDLED_PLUGIN_DEFINITIONS } = await import(${JSON.stringify(sourceDefinitionsUrl)});
process.stdout.write(JSON.stringify(BUNDLED_PLUGIN_DEFINITIONS.map(({ catalogId, manifest, prebuilt, defaultEnabled }) => ({
  catalogId,
  pluginId: manifest.pluginId,
  version: manifest.version,
  defaultEnabled,
  sha256: prebuilt?.sha256,
  sri: prebuilt?.sri,
}))));
`;

function probeSourceDefinitions(variant) {
  const env = { ...process.env };
  if (variant === undefined) delete env.CLOWDER_FEEDBACK_VARIANT;
  else env.CLOWDER_FEEDBACK_VARIANT = variant;
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', sourceDefinitionsProbe], {
    cwd: apiRoot,
    encoding: 'utf8',
    env,
    windowsHide: true,
  });
}

test('source feedback variant selects exactly one public or intern 15-package set', () => {
  const read = (variant) => {
    const result = probeSourceDefinitions(variant);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const publicDefinitions = read(undefined);
  const internDefinitions = read('intern');
  for (const [variant, definitions, featureIds, excludedFeedback, includedFeedback] of [
    ['public', publicDefinitions, publicFeatureIds, 'official.feedback-intern', 'official.feedback'],
    ['intern', internDefinitions, internFeatureIds, 'official.feedback', 'official.feedback-intern'],
  ]) {
    const ids = definitions.map(({ pluginId }) => pluginId);
    assert.equal(definitions.length, 15);
    assert.deepEqual(ids.filter((id) => bundledAgentIds.includes(id)).sort(), [...bundledAgentIds].sort());
    assert.deepEqual(ids.filter((id) => !bundledAgentIds.includes(id)).sort(), [...featureIds].sort());
    assert.equal(ids.includes(excludedFeedback), false);
    assert.equal(ids.filter((id) => id === includedFeedback).length, 1);
    assert.equal(ids.includes('official.rsi-lab-portal'), false);
    for (const { pluginId, defaultEnabled } of definitions) {
      assert.equal(typeof defaultEnabled, 'boolean', `${pluginId} must declare defaultEnabled in source metadata`);
    }
    const enabledFeatures = ['dev.clowder.genoffice-docx', 'official.paas-easter-egg', 'official.quick-phrases'];
    if (variant === 'public') enabledFeatures.push('official.github-operations');
    assert.deepEqual(
      definitions
        .filter(({ defaultEnabled }) => defaultEnabled)
        .map(({ pluginId }) => pluginId)
        .sort(),
      [...enabledFeatures, 'official.agent-codeagent', includedFeedback].sort(),
    );
    const disabledFeatures = ['official.memory', 'official.storage-governance'];
    if (variant === 'intern') disabledFeatures.push('official.github-operations');
    assert.deepEqual(
      definitions
        .filter(({ defaultEnabled }) => !defaultEnabled)
        .map(({ pluginId }) => pluginId)
        .sort(),
      [
        'official.agent-a2a',
        'official.agent-agy',
        'official.agent-claude-code',
        'official.agent-codex',
        'official.agent-dsh',
        'official.agent-kimi',
        'official.agent-opencode',
        ...disabledFeatures,
      ].sort(),
    );
    for (const { sha256, sri } of definitions) {
      assert.match(sha256, /^[a-f0-9]{64}$/);
      assert.match(sri, /^sha512-[A-Za-z0-9+/]{86}==$/);
    }
  }
  const feedbackFreeIds = (definitions) =>
    definitions
      .map(({ pluginId }) => pluginId)
      .filter((id) => !id.startsWith('official.feedback'))
      .sort();
  assert.deepEqual(feedbackFreeIds(publicDefinitions), feedbackFreeIds(internDefinitions));
  const invalid = probeSourceDefinitions('enterprise');
  assert.notEqual(invalid.status, 0);
  assert.match(
    `${invalid.stderr}${invalid.stdout}`,
    /CLOWDER_FEEDBACK_VARIANT|enterprise|feedback|variant|unsupported|invalid/i,
  );
});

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

test('official cold start and failed catalog refresh classify all platform bundles after taxonomy returns 404', async () => {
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
  const windowsX64 = process.platform === 'win32' && process.arch === 'x64';
  assert.equal(bundled.length, windowsX64 ? 15 : 8);
  assert.equal(
    bundled.some((entry) => entry.pluginId === 'official.rsi-lab-portal'),
    false,
  );
  assert.deepEqual(
    bundled.filter((entry) => !entry.taxonomy).map((entry) => entry.pluginId),
    [],
  );
  const engines = bundled.filter((entry) => entry.taxonomy?.category === 'agent');
  assert.equal(engines.length, 8);
  assert.deepEqual(engines.map((entry) => entry.pluginId).sort(), [...bundledAgentIds].sort());
  assert.equal(bundled.length - engines.length, windowsX64 ? 7 : 0);
  if (windowsX64) {
    const intern = featureReceipt.packages.some(({ pluginId }) => pluginId === 'official.feedback-intern');
    const expected = intern ? 'official.feedback-intern' : 'official.feedback';
    const feedback = bundled.find((entry) => entry.pluginId === expected);
    assert.ok(feedback);
    assert.equal(feedback.distribution, 'bundled');
    assert.deepEqual(feedback.taxonomy, {
      category: 'core',
      setupLevel: 'zero-config',
      capabilityTags: ['panel'],
      platforms: ['win32', 'darwin', 'linux'],
      summaryZh: intern ? '整理脱敏报告并打开 CodeHub 建议单' : '整理截图与诊断信息并生成脱敏反馈',
    });
    assert.equal(bundled.filter((entry) => entry.pluginId.startsWith('official.feedback')).length, 1);
  }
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
