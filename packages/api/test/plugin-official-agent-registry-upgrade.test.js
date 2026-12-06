import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostOfficialPluginCatalog } from '../dist/domains/plugin/manager/host-official-catalog.js';
import {
  OFFICIAL_BUNDLED_CATALOG_ENTRIES,
  OFFICIAL_BUNDLED_MANIFESTS,
} from '../dist/domains/plugin/official-catalog.js';
import { OfficialPluginManagerCatalogAdapter } from '../dist/domains/plugin/runtime-composition.js';

const pluginId = 'official.agent-kimi';
const bundled = OFFICIAL_BUNDLED_CATALOG_ENTRIES.find((entry) => entry.pluginId === pluginId);
const manifest = OFFICIAL_BUNDLED_MANIFESTS.find((entry) => entry.pluginId === pluginId);
const version = '0.2.0-alpha.99';
const sha = `sha512-${Buffer.alloc(64, 18).toString('base64')}`;

function registryRelease(releaseVersion, packageName = bundled.packageName) {
  return {
    version: releaseVersion,
    contractVersion: manifest.contractVersion,
    manifestPath: 'plugin.yaml',
    artifact: {
      kind: 'npm',
      packageName,
      version: releaseVersion,
      tarballUrl: `https://registry.npmjs.org/${packageName}/-/agent-kimi-${releaseVersion}.tgz`,
      integrity: sha,
      shasum: '1'.repeat(40),
      provenance: {
        repository: 'https://github.com/zts212653/clowder-ai-plugins',
        sourceDirectory: 'packages/agent-kimi',
      },
    },
  };
}

test('Manager discovery projects newer same-identity Agent Registry metadata for verified archive update', async () => {
  const raw = {
    schemaVersion: '1',
    plugins: [
      {
        pluginId,
        name: 'New Registry display',
        description: manifest.description,
        icon: manifest.icon,
        publisher: { id: 'clowder-ai', name: 'Clowder AI' },
        versions: [registryRelease(version)],
      },
    ],
  };
  const catalog = createHostOfficialPluginCatalog(async () => raw);
  const manager = new OfficialPluginManagerCatalogAdapter(catalog, OFFICIAL_BUNDLED_MANIFESTS);
  const before = (await manager.localSnapshot()).candidates.find((entry) => entry.pluginId === pluginId);
  assert.equal(before.version, bundled.version);
  assert.equal(before.displayName, manifest.name);
  const fetched = await catalog.snapshot();
  assert.equal(fetched.status, 'fresh', fetched.errorCode);
  assert.equal(fetched.entries.find((entry) => entry.pluginId === pluginId).version, version);
  const latest = (await manager.snapshot()).candidates.find((entry) => entry.pluginId === pluginId);
  assert.equal(latest?.version, version);
  assert.equal(latest.packageDigest, sha);
  assert.equal(latest.displayName, 'New Registry display');
  assert.equal(latest.compatibleReplacement, false);
  assert.equal(latest.updateRequiresValidation, true);
  assert.equal(latest.contributions, undefined);
  assert.equal(manifest.name, before.displayName);
});

test('Manager discovery rejects Registry mismatches outside the same shipped upgrade identity', () => {
  const catalog = createHostOfficialPluginCatalog(async () => {
    throw new Error('No network');
  });
  const manager = new OfficialPluginManagerCatalogAdapter(catalog, OFFICIAL_BUNDLED_MANIFESTS);
  const entry = {
    ...bundled,
    distribution: 'registry',
    version,
    packageDigest: sha,
    presentation: { displayName: 'Untrusted mismatch' },
  };
  for (const attempted of [
    { ...entry, packageName: '@other/agent-kimi' },
    { ...entry, catalogId: 'other-source' },
    { ...entry, version: '0.0.1' },
    { ...entry, version: bundled.version },
  ]) {
    const projection = manager.projectSnapshot({ entries: [attempted], status: 'fresh', checkedAt: 1 });
    assert.equal(projection.status, 'degraded');
    assert.deepEqual(projection.candidates, []);
  }
});
