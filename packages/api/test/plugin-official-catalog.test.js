import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BUNDLED_AGENT_DEFINITIONS,
  BUNDLED_FEATURE_DEFINITIONS,
  BUNDLED_PLUGIN_DEFINITIONS,
} from '../dist/domains/plugin/bundled-plugin-definitions.js';
import { HostInventoryControlPlane } from '../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/stores.js';
import { compareOfficialPluginVersions } from '../dist/domains/plugin/manager/official-catalog-provider.js';
import { OFFICIAL_BUNDLED_DEFAULTS, OFFICIAL_PLUGIN_POLICIES } from '../dist/domains/plugin/official-catalog.js';
import { OfficialPluginPackageInstaller } from '../dist/domains/plugin/official-package-installer.js';

test('offline Companion bootstrap uses the exact published alpha.13 archive from its published source', () => {
  const companion = OFFICIAL_PLUGIN_POLICIES.find((entry) => entry.catalogId === 'companion');
  assert.ok(companion);
  assert.equal(companion.bootstrapRelease.version, '0.1.0-alpha.13');
  assert.equal(
    companion.bootstrapRelease.packageDigest,
    'sha512-ABEFM559peLzWfxlBKiCtYznDZ+olFdjfH/P7BZ6qeeykVCyUdtA7abF9jkrvzZefNvx3ghDk9n1IRgmP9lU/A==',
  );
  assert.equal(
    companion.bootstrapRelease.archiveUrl,
    'https://registry.npmjs.org/@clowder-ai/companion/-/companion-0.1.0-alpha.13.tgz',
  );
});

test('compares arbitrarily large SemVer numeric identifiers without precision loss', () => {
  assert.equal(compareOfficialPluginVersions('0.1.0-alpha.9007199254740993', '0.1.0-alpha.9007199254740992'), 1);
  assert.equal(compareOfficialPluginVersions('9007199254740993.0.0', '9007199254740992.0.0'), 1);
});

test('seven canonical Agent releases install through the exact offline bundled catalog', async (t) => {
  const { packages } = JSON.parse(
    await readFile(new URL('../src/domains/plugin/bundled-agent-archive-inputs.json', import.meta.url), 'utf8'),
  );
  const index = JSON.parse(
    await readFile(new URL('../dist/domains/plugin/bundled-packages/index.json', import.meta.url), 'utf8'),
  );
  const agentIds = new Set(BUNDLED_AGENT_DEFINITIONS.map(({ manifest }) => manifest.pluginId));
  const entries = OFFICIAL_BUNDLED_DEFAULTS.filter((entry) => agentIds.has(entry.pluginId));
  const pluginIds = entries.map(({ pluginId }) => pluginId).sort();
  assert.deepEqual(packages.map(({ pluginId }) => pluginId).sort(), pluginIds);
  assert.deepEqual(
    Object.keys(index)
      .filter((id) => id.startsWith('official.agent-'))
      .sort(),
    pluginIds,
  );
  for (const { pluginId, sri } of packages) assert.equal(index[pluginId].packageDigest, sri, pluginId);
  assert.deepEqual(pluginIds, [
    'official.agent-a2a',
    'official.agent-agy',
    'official.agent-claude-code',
    'official.agent-codex',
    'official.agent-dsh',
    'official.agent-kimi',
    'official.agent-opencode',
  ]);
  const packagesRoot = await mkdtemp(join(tmpdir(), 'official-bundled-agent-'));
  t.after(() => rm(packagesRoot, { recursive: true, force: true }));
  const store = new MemoryPluginInventoryStore();
  const catalog = { entries, status: 'fresh', checkedAt: null };
  const installer = new OfficialPluginPackageInstaller({
    inventory: new HostInventoryControlPlane(store),
    packagesRoot,
  });
  for (const entry of entries) {
    assert.equal(entry.catalogId, entry.pluginId);
    assert.equal(entry.distribution, 'bundled');
    const installed = await installer.installFromSnapshot(catalog, entry.catalogId, {
      version: entry.version,
      packageDigest: entry.packageDigest,
    });
    const record = await store.read.packages.get(installed.packageDigest);
    assert.equal(record.manifest.pluginId, entry.pluginId);
    assert.equal(record.manifest.version, entry.version);
    assert.equal(record.provenance.kind, 'catalog');
    assert.equal(record.provenance.packageName, entry.packageName);
    assert.equal(record.provenance.catalogId, entry.catalogId);
  }
  assert.deepEqual((await store.read.instances.list()).map(({ pluginId }) => pluginId).sort(), pluginIds);
});

test('public bundled metadata ships seven agents and six features with no default disable policy', () => {
  assert.equal(BUNDLED_AGENT_DEFINITIONS.length, 7);
  assert.equal(BUNDLED_FEATURE_DEFINITIONS.length, 6);
  assert.equal(BUNDLED_PLUGIN_DEFINITIONS.length, 13);
  for (const definition of BUNDLED_PLUGIN_DEFINITIONS) {
    assert.equal(definition.defaultEnabled, undefined, definition.manifest.pluginId);
    const entry = OFFICIAL_BUNDLED_DEFAULTS.find(({ pluginId }) => pluginId === definition.manifest.pluginId);
    if (entry !== undefined) assert.equal(entry.defaultEnabled, undefined, entry.pluginId);
  }
  const featureIds = BUNDLED_FEATURE_DEFINITIONS.map(({ manifest }) => manifest.pluginId).sort();
  assert.deepEqual(featureIds, [
    'dev.clowder.genoffice-docx',
    'official.feedback',
    'official.github-operations',
    'official.memory',
    'official.quick-phrases',
    'official.storage-governance',
  ]);
});
