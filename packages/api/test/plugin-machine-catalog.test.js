import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  loadMachinePluginCatalog,
  MachineOfficialPluginCatalog,
  OfficialPluginManagerCatalogAdapter,
} from '../dist/domains/plugin/index.js';
import { createHostOfficialPluginCatalog } from '../dist/domains/plugin/manager/host-official-catalog.js';
import { OFFICIAL_BUNDLED_MANIFESTS } from '../dist/domains/plugin/official-catalog.js';

const digest = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;

function rawCatalog() {
  return {
    schemaVersion: '1',
    plugins: [
      {
        pluginId: 'dev.clowder.video-analysis',
        name: 'Video Analysis',
        description: {
          default: 'Analyze remote videos.',
          translations: { 'zh-CN': '分析远程视频。' },
        },
        icon: { type: 'svg', src: 'assets/icon.svg' },
        publisher: { id: 'clowder-ai', name: 'Clowder AI' },
        keywords: ['analysis', 'video'],
        versions: [
          {
            version: '0.1.0-alpha.0',
            contractVersion: '0.1.0-beta.13',
            manifestPath: 'plugin.yaml',
            artifact: {
              kind: 'npm',
              packageName: '@clowder-ai/video-analysis',
              version: '0.1.0-alpha.0',
              tarballUrl: 'https://registry.npmjs.org/@clowder-ai/video-analysis/-/video-analysis-0.1.0-alpha.0.tgz',
              integrity: digest,
              shasum: '0'.repeat(40),
              provenance: {
                repository: 'https://github.com/zts212653/clowder-ai-plugins',
                sourceDirectory: 'packages/video-analysis',
              },
            },
          },
        ],
      },
    ],
  };
}

function canonicalValidator(value) {
  return { valid: true, catalog: value, errors: [] };
}

test('projects canonical machine catalog release truth', async () => {
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => rawCatalog(),
    validateCatalog: canonicalValidator,

    now: () => 1_000,
  });

  const snapshot = await provider.snapshot();
  assert.equal(snapshot.status, 'fresh');
  assert.equal(snapshot.checkedAt, 1_000);
  assert.deepEqual(snapshot.entries, [
    {
      catalogId: 'dev.clowder.video-analysis',
      pluginId: 'dev.clowder.video-analysis',
      packageName: '@clowder-ai/video-analysis',
      version: '0.1.0-alpha.0',
      distribution: 'registry',
      archiveUrl: 'https://registry.npmjs.org/@clowder-ai/video-analysis/-/video-analysis-0.1.0-alpha.0.tgz',
      packageDigest: digest,
      keywords: ['analysis', 'video'],
      presentation: {
        displayName: 'Video Analysis',
        description: {
          default: 'Analyze remote videos.',
          translations: { 'zh-CN': '分析远程视频。' },
        },
        icon: { type: 'svg', src: 'assets/icon.svg' },
        publisher: 'Clowder AI',
      },
    },
  ]);

  const managerCatalog = await new OfficialPluginManagerCatalogAdapter(provider, []).snapshot();
  assert.equal(managerCatalog.status, 'fresh');
  assert.deepEqual(managerCatalog.candidates[0], {
    catalogId: 'dev.clowder.video-analysis',
    pluginId: 'dev.clowder.video-analysis',
    packageName: '@clowder-ai/video-analysis',
    version: '0.1.0-alpha.0',
    packageDigest: digest,
    keywords: ['analysis', 'video'],
    displayName: 'Video Analysis',
    description: {
      default: 'Analyze remote videos.',
      translations: { 'zh-CN': '分析远程视频。' },
    },
    icon: { type: 'svg', src: 'assets/icon.svg' },
    publisher: 'Clowder AI',
    ownerAuthRequired: false,
    compatibleReplacement: false,
    updateRequiresValidation: true,
  });
});

test('projects the Host bundle locally without starting remote catalog discovery', async () => {
  let remoteLoads = 0;
  const bundled = {
    catalogId: 'chatgpt-dot',
    pluginId: 'official.chatgpt-dot',
    packageName: '@clowder-ai/chatgpt-dot',
    version: '0.1.0',
    distribution: 'bundled',
    archiveUrl: 'builtin://chatgpt-dot',
    packageDigest: digest,
    presentation: {
      displayName: 'ChatGPT Dot',
      publisher: 'Clowder AI',
    },
  };
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => {
      remoteLoads += 1;
      return new Promise(() => {});
    },
    validateCatalog: canonicalValidator,
    hostPolicies: [],
    bundledEntries: [bundled],
  });
  const catalog = new OfficialPluginManagerCatalogAdapter(provider, []);

  const snapshot = await catalog.localSnapshot();

  assert.equal(remoteLoads, 0);
  assert.equal(snapshot.status, 'loading');
  assert.deepEqual(
    snapshot.candidates.map((candidate) => candidate.pluginId),
    ['official.chatgpt-dot'],
  );
});

test('uses a newer same-package registry release for an opted-in bundle and keeps the offline bootstrap', async () => {
  const upstream = rawCatalog();
  const plugin = upstream.plugins[0];
  const release = plugin.versions[0];
  const bundled = {
    catalogId: plugin.pluginId,
    pluginId: plugin.pluginId,
    packageName: release.artifact.packageName,
    version: '0.1.0-alpha.0',
    distribution: 'bundled',
    archiveUrl: 'builtin://example',
    packageDigest: digest,
    presentation: { displayName: plugin.name, publisher: plugin.publisher.name },
  };
  plugin.versions = [
    {
      ...release,
      version: '0.1.0-alpha.1',
      artifact: {
        ...release.artifact,
        version: '0.1.0-alpha.1',
        integrity: `sha512-${Buffer.alloc(64, 8).toString('base64')}`,
      },
    },
  ];
  const makeProvider = (catalog, registryUpgradeIds = [bundled.pluginId]) =>
    new MachineOfficialPluginCatalog({
      loadCatalog: async () => catalog,
      validateCatalog: canonicalValidator,
      bundledEntries: [bundled],
      registryUpgradeIds,
    });

  const provider = makeProvider(upstream);
  assert.deepEqual(provider.localSnapshot().entries, [bundled]);
  const snapshot = await provider.snapshot();
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].distribution, 'registry');
  assert.equal(snapshot.entries[0].version, '0.1.0-alpha.1');
  assert.equal(snapshot.entries[0].bundled, true);
  const enriched = { ...bundled, keywords: plugin.keywords };
  assert.deepEqual((await makeProvider(upstream, []).snapshot()).entries, [enriched]);

  const otherPackage = structuredClone(upstream);
  otherPackage.plugins[0].versions[0].artifact.packageName = '@clowder-ai/other';
  assert.deepEqual((await makeProvider(otherPackage).snapshot()).entries, [bundled]);
  assert.deepEqual((await makeProvider(rawCatalog()).snapshot()).entries, [enriched]);
});

test('projects official Memory updates for archive validation despite an older bundled manifest', async () => {
  const catalog = rawCatalog();
  const plugin = catalog.plugins[0];
  plugin.pluginId = 'official.memory';
  plugin.versions[0].version = '0.1.0-candidate.37';
  plugin.versions[0].artifact.packageName = '@clowder-ai/memory-plugin';
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => catalog,
    validateCatalog: canonicalValidator,
  });
  const bundledManifest = { pluginId: 'official.memory', version: '0.1.0-candidate.33' };
  const manager = new OfficialPluginManagerCatalogAdapter(provider, [bundledManifest], (manifest) => ({
    valid: true,
    manifest,
  }));
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.status, 'fresh');
  assert.equal(snapshot.candidates[0].version, '0.1.0-candidate.37');
  assert.equal(snapshot.candidates[0].updateRequiresValidation, true);
});

test('selects the newest validated release independently of catalog array order', async () => {
  const catalog = rawCatalog();
  catalog.plugins[0].versions = [
    catalog.plugins[0].versions[0],
    {
      ...catalog.plugins[0].versions[0],
      version: '0.1.0-alpha.2',
      artifact: {
        ...catalog.plugins[0].versions[0].artifact,
        version: '0.1.0-alpha.2',
        tarballUrl: 'https://registry.npmjs.org/@clowder-ai/video-analysis/-/video-analysis-0.1.0-alpha.2.tgz',
        integrity: `sha512-${Buffer.alloc(64, 8).toString('base64')}`,
      },
    },
  ];
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => catalog,
    validateCatalog: canonicalValidator,

    now: () => 1_500,
  });

  const snapshot = await provider.snapshot();
  assert.equal(snapshot.entries[0].version, '0.1.0-alpha.2');
  assert.equal(snapshot.entries[0].packageDigest, `sha512-${Buffer.alloc(64, 8).toString('base64')}`);
});

test('fails closed when catalog validation fails but discovers valid entries', async () => {
  const invalid = new MachineOfficialPluginCatalog({
    loadCatalog: async () => rawCatalog(),
    validateCatalog: () => ({ valid: false, errors: [{ message: 'invalid' }] }),

    now: () => 2_000,
  });
  assert.deepEqual(await invalid.snapshot(), {
    entries: [],
    status: 'degraded',
    checkedAt: 2_000,
    errorCode: 'CATALOG_CONTRACT_INVALID',
  });

  const missingPolicy = new MachineOfficialPluginCatalog({
    loadCatalog: async () => rawCatalog(),
    validateCatalog: canonicalValidator,

    now: () => 3_000,
  });
  const discovered = await missingPolicy.snapshot();
  assert.equal(discovered.status, 'fresh');
  assert.equal(discovered.checkedAt, 3_000);
  assert.equal(discovered.entries.length, 1);
  assert.equal(discovered.entries[0].pluginId, 'dev.clowder.video-analysis');
  const manager = await new OfficialPluginManagerCatalogAdapter(missingPolicy, []).snapshot();
  assert.equal(manager.candidates[0].pluginId, 'dev.clowder.video-analysis');
});

test('retains the last canonical machine catalog when a later read fails', async () => {
  let fail = false;
  let now = 4_000;
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => {
      if (fail) throw new Error('private upstream detail');
      return rawCatalog();
    },
    validateCatalog: canonicalValidator,
    now: () => now,
  });

  assert.equal((await provider.snapshot()).status, 'fresh');
  fail = true;
  now = 5_000;
  const degraded = await provider.snapshot();
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.errorCode, 'CATALOG_FETCH_FAILED');
  assert.equal(degraded.checkedAt, 5_000);
  assert.equal(degraded.entries[0].pluginId, 'dev.clowder.video-analysis');
  assert.equal(JSON.stringify(degraded).includes('private upstream detail'), false);
});

test('retries a failed catalog read on the next snapshot request', async () => {
  let loadCount = 0;
  let now = 5_500;
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => {
      loadCount += 1;
      if (loadCount === 1) throw new Error('temporary network failure');
      return rawCatalog();
    },
    validateCatalog: canonicalValidator,
    hostPolicies: [],
    now: () => now,
  });

  const degraded = await provider.snapshot();
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.errorCode, 'CATALOG_FETCH_FAILED');
  assert.equal(loadCount, 1);

  now += 1;
  const recovered = await provider.snapshot();
  assert.equal(recovered.status, 'fresh');
  assert.equal(recovered.checkedAt, now);
  assert.equal(loadCount, 2);
});

test('coalesces only concurrent refreshes and reloads the catalog on the next snapshot request', async () => {
  let loadCount = 0;
  let now = 6_000;
  let releaseFirstLoad;
  const firstLoad = new Promise((resolve) => {
    releaseFirstLoad = resolve;
  });
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => {
      loadCount += 1;
      if (loadCount === 1) await firstLoad;
      return rawCatalog();
    },
    validateCatalog: canonicalValidator,
    now: () => now,
  });

  const first = provider.snapshot();
  const concurrent = provider.snapshot();
  assert.equal(loadCount, 1);
  releaseFirstLoad();
  const [firstSnapshot, concurrentSnapshot] = await Promise.all([first, concurrent]);
  assert.deepEqual(concurrentSnapshot, firstSnapshot);

  now = 6_001;
  const refreshed = await provider.snapshot();
  assert.equal(loadCount, 2);
  assert.equal(refreshed.checkedAt, 6_001);
});

test('loads the configured machine catalog through a bounded HTTPS-only reader', async () => {
  const catalog = rawCatalog();
  const body = Buffer.from(JSON.stringify(catalog));
  const loaded = await loadMachinePluginCatalog('https://raw.githubusercontent.com/example/catalog.json', {
    fetchFn: async (_url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.accept, 'application/json');
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(body.byteLength) },
      });
    },
  });

  assert.deepEqual(loaded, catalog);
  await assert.rejects(loadMachinePluginCatalog('http://raw.githubusercontent.com/example/catalog.json'), /HTTPS/);
  await assert.rejects(
    loadMachinePluginCatalog('https://example.com/catalog.json', {
      fetchFn: async () => new Response('{}', { status: 200, headers: { 'content-type': 'text/plain' } }),
    }),
    /not JSON/,
  );
});

test('rejects an oversized machine catalog before buffering it', async () => {
  await assert.rejects(
    loadMachinePluginCatalog('https://raw.githubusercontent.com/example/catalog.json', {
      maxBytes: 32,
      fetchFn: async () =>
        new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-length': '33' },
        }),
    }),
    /size limit/,
  );
});

function releaseCatalog(version, seed) {
  const raw = rawCatalog();
  const release = raw.plugins[0].versions[0];
  release.version = version;
  release.artifact.version = version;
  release.artifact.tarballUrl = `https://registry.npmjs.org/@clowder-ai/video-analysis/-/video-analysis-${version}.tgz`;
  release.artifact.integrity = `sha512-${Buffer.alloc(64, seed).toString('base64')}`;
  return raw;
}

for (const [name, mutate, code] of [
  ['rollback', () => releaseCatalog('1.0.0', 1), 'CATALOG_ROLLBACK_REJECTED'],
  [
    'same-version digest change',
    (raw) => {
      raw.plugins[0].versions[0].artifact.integrity = digest;
      return raw;
    },
    'CATALOG_EQUIVOCATION_REJECTED',
  ],
  [
    'same-version archive change',
    (raw) => {
      raw.plugins[0].versions[0].artifact.tarballUrl += '?changed';
      return raw;
    },
    'CATALOG_EQUIVOCATION_REJECTED',
  ],
  [
    'same-version presentation change',
    (raw) => {
      raw.plugins[0].name = 'Different publisher claim';
      return raw;
    },
    'CATALOG_EQUIVOCATION_REJECTED',
  ],
  [
    'same-version package identity change',
    (raw) => {
      raw.plugins[0].versions[0].artifact.packageName = '@other/package';
      return raw;
    },
    'CATALOG_EQUIVOCATION_REJECTED',
  ],
  ['new-version digest reuse', () => releaseCatalog('3.0.0', 2), 'CATALOG_EQUIVOCATION_REJECTED'],
]) {
  test(`machine release continuity rejects ${name} and preserves the trusted snapshot`, async () => {
    let raw = releaseCatalog('2.0.0', 2);
    let now = 1;
    const provider = new MachineOfficialPluginCatalog({
      loadCatalog: async () => raw,
      validateCatalog: canonicalValidator,
      now: () => now,
    });
    const first = await provider.snapshot();
    raw = mutate(structuredClone(raw));
    now++;
    const rejected = await provider.snapshot();
    assert.equal(rejected.status, 'degraded');
    assert.equal(rejected.errorCode, code);
    assert.deepEqual(rejected.entries, first.entries);
    raw = releaseCatalog('3.0.0', 3);
    now++;
    const recovered = await provider.snapshot();
    assert.equal(recovered.status, 'fresh');
    assert.equal(recovered.entries[0].version, '3.0.0');
  });
}

test('continuity retains historical digest bindings across upgrades and temporary catalog omission', async () => {
  let raw = releaseCatalog('1.0.0', 1);
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => raw,
    validateCatalog: canonicalValidator,
  });
  await provider.snapshot();
  raw = releaseCatalog('2.0.0', 2);
  const trusted = await provider.snapshot();
  raw = releaseCatalog('3.0.0', 1);
  const reused = await provider.snapshot();
  assert.equal(reused.errorCode, 'CATALOG_EQUIVOCATION_REJECTED');
  assert.deepEqual(reused.entries, trusted.entries);
  raw = { schemaVersion: '1', plugins: [] };
  assert.equal((await provider.snapshot()).status, 'fresh');
  raw = releaseCatalog('1.0.0', 1);
  assert.equal((await provider.snapshot()).errorCode, 'CATALOG_ROLLBACK_REJECTED');
});

// An overlay upgrade must outrank the Windows bundle as well as its base release.
const baseMemoryVersion = '1.0.0-candidate.1';
const overlayMemoryVersion = '1.0.0-candidate.2';
const nextMemoryVersion = '1.0.0-candidate.3';

function memoryCatalog(version, contractVersion, fill) {
  const plugin = rawCatalog().plugins[0];
  plugin.pluginId = 'official.memory';
  plugin.name = 'Memory';
  plugin.keywords = ['memory'];
  const release = plugin.versions[0];
  release.version = version;
  release.contractVersion = contractVersion;
  release.artifact.packageName = '@clowder-ai/memory-plugin';
  release.artifact.version = version;
  release.artifact.tarballUrl = `https://registry.npmjs.org/@clowder-ai/memory-plugin/-/memory-plugin-${version}.tgz`;
  release.artifact.integrity = `sha512-${Buffer.alloc(64, fill).toString('base64')}`;
  release.artifact.provenance.sourceDirectory = 'packages/memory-plugin';
  return { schemaVersion: '1', plugins: [plugin] };
}

test('selects the compatible overlay release without changing the base view or unrelated plugins', async () => {
  const base = rawCatalog();
  base.plugins.push(...memoryCatalog(baseMemoryVersion, '0.3.2-candidate.0', 4).plugins);
  const before = structuredClone(base);
  const oldProvider = createHostOfficialPluginCatalog(
    async () => base,
    async () => ({}),
  );
  const oldView = await oldProvider.snapshot();
  assert.equal(oldView.status, 'fresh');
  assert.equal(oldView.entries.find(({ pluginId }) => pluginId === 'official.memory')?.version, baseMemoryVersion);

  const overlay = memoryCatalog(overlayMemoryVersion, '0.4.0-candidate.3', 6);
  const provider = createHostOfficialPluginCatalog(
    async () => base,
    async () => ({}),
    undefined,
    async () => overlay,
  );
  const snapshot = await new OfficialPluginManagerCatalogAdapter(provider, OFFICIAL_BUNDLED_MANIFESTS).snapshot();
  assert.equal(snapshot.status, 'fresh');
  const memory = snapshot.candidates.find(({ pluginId }) => pluginId === 'official.memory');
  assert.equal(memory?.version, overlayMemoryVersion);
  assert.equal(memory?.packageDigest, overlay.plugins[0].versions[0].artifact.integrity);
  assert.equal(memory?.updateRequiresValidation, true);
  assert.deepEqual(
    (await provider.snapshot()).entries.filter(({ pluginId }) => pluginId !== 'official.memory'),
    oldView.entries.filter(({ pluginId }) => pluginId !== 'official.memory'),
  );
  assert.deepEqual(base, before);
});

test('a missing or altered contract overlay preserves the last jointly accepted snapshot', async () => {
  const base = memoryCatalog(baseMemoryVersion, '0.3.2-candidate.0', 4);
  const release = memoryCatalog(overlayMemoryVersion, '0.4.0-candidate.3', 6);
  let overlay;
  const provider = createHostOfficialPluginCatalog(
    async () => base,
    async () => ({}),
    undefined,
    async () => {
      if (!overlay) throw new Error('overlay is unavailable');
      return overlay;
    },
  );
  const bootstrap = provider.localSnapshot();
  const cold = await provider.snapshot();
  assert.equal(cold.status, 'degraded');
  assert.equal(cold.errorCode, 'CATALOG_FETCH_FAILED');
  assert.deepEqual(cold.entries, bootstrap.entries);

  overlay = release;
  const accepted = await provider.snapshot();
  assert.equal(accepted.status, 'fresh');
  assert.equal(accepted.entries.find(({ pluginId }) => pluginId === 'official.memory')?.version, overlayMemoryVersion);

  for (const [incoming, errorCode] of [
    [undefined, 'CATALOG_FETCH_FAILED'],
    [{ schemaVersion: '2', plugins: [] }, 'CATALOG_CONTRACT_INVALID'],
    [memoryCatalog(nextMemoryVersion, '0.4.0-candidate.4', 7), 'CATALOG_CONTRACT_INVALID'],
    [memoryCatalog(overlayMemoryVersion, '0.4.0-candidate.3', 7), 'CATALOG_EQUIVOCATION_REJECTED'],
    [{ schemaVersion: '1', plugins: [] }, 'CATALOG_ROLLBACK_REJECTED'],
  ]) {
    overlay = incoming;
    const declined = await provider.snapshot();
    assert.equal(declined.status, 'degraded');
    assert.equal(declined.errorCode, errorCode);
    assert.deepEqual(declined.entries, accepted.entries);
  }

  const higher = memoryCatalog(nextMemoryVersion, '0.4.0-candidate.3', 7);
  const rewritten = memoryCatalog(overlayMemoryVersion, '0.4.0-candidate.3', 8);
  overlay = structuredClone(higher);
  overlay.plugins[0].versions.push(...rewritten.plugins[0].versions);
  const tamperedHistory = await provider.snapshot();
  assert.equal(tamperedHistory.errorCode, 'CATALOG_EQUIVOCATION_REJECTED');
  assert.deepEqual(tamperedHistory.entries, accepted.entries);

  overlay = higher;
  assert.equal(
    (await provider.snapshot()).entries.find(({ pluginId }) => pluginId === 'official.memory')?.version,
    nextMemoryVersion,
  );
});

test('loads the canonical catalog and the built-in contract path together', { timeout: 2_000 }, async (t) => {
  const baseUrl = 'https://raw.githubusercontent.com/zts212653/clowder-ai-plugins/main/catalog/';
  const base = memoryCatalog(baseMemoryVersion, '0.3.2-candidate.0', 4);
  const overlay = memoryCatalog(overlayMemoryVersion, '0.4.0-candidate.3', 6);
  const urls = [];
  const ready = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input);
    urls.push(url);
    assert.equal(options.redirect, 'error');
    if (urls.length === 2) ready.resolve();
    await ready.promise;
    const catalog = url.endsWith('/catalog.json') ? base : overlay;
    return new Response(JSON.stringify(catalog), { headers: { 'content-type': 'application/json' } });
  });

  const snapshot = await createHostOfficialPluginCatalog(undefined, async () => ({})).snapshot();
  assert.deepEqual(urls, [`${baseUrl}catalog.json`, `${baseUrl}host-contracts/0.4.0-candidate.3.json`]);
  assert.equal(snapshot.status, 'fresh');
  assert.equal(snapshot.entries.find(({ pluginId }) => pluginId === 'official.memory')?.version, overlayMemoryVersion);
});
