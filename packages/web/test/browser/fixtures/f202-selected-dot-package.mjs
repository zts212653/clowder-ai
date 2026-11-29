import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchOfficialPackageArchive } from '../../../../api/dist/domains/plugin/bundled-package-source.js';
import { BUNDLED_PLUGIN_DEFINITIONS } from '../../../../api/dist/domains/plugin/bundled-plugin-definitions.js';
import { CHATGPT_DOT_PLUGIN_MANIFEST } from '../../../../api/dist/domains/plugin/chatgpt-dot-manifest.js';
import { FilesystemVerifiedPluginPackageLocator } from '../../../../api/dist/domains/plugin/external-runtime/filesystem-package-locator.js';
import { MachineOfficialPluginCatalog } from '../../../../api/dist/domains/plugin/manager/machine-catalog-provider.js';
import {
  OFFICIAL_BUNDLED_CATALOG_ENTRIES,
  OFFICIAL_BUNDLED_MANIFESTS,
} from '../../../../api/dist/domains/plugin/official-catalog.js';
import { OfficialPluginManagerCatalogAdapter } from '../../../../api/dist/domains/plugin/runtime-composition.js';

const contractRoot = new URL('../../../../api/node_modules/@clowder-ai/plugin-contract/', import.meta.url);
const contractPackage = JSON.parse(await readFile(new URL('package.json', contractRoot), 'utf8'));
const { validatePluginCatalog } = await import(new URL(contractPackage.exports['.'].import, contractRoot));

/** Read the Host's current selection, never a test-owned version or archive filename. */
export async function loadSelectedDotPackage() {
  const definition = BUNDLED_PLUGIN_DEFINITIONS.find((item) => item.manifest.pluginId === 'official.chatgpt-dot');
  assert.ok(definition, 'the Host must still select Dot');
  assert.deepEqual(definition.manifest, CHATGPT_DOT_PLUGIN_MANIFEST);
  const entry = OFFICIAL_BUNDLED_CATALOG_ENTRIES.find((item) => item.catalogId === definition.catalogId);
  assert.ok(entry);
  assert.equal(entry.pluginId, definition.manifest.pluginId);
  assert.equal(entry.version, definition.manifest.version);
  const bytes = await fetchOfficialPackageArchive(entry);
  const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(archiveSha256, definition.prebuilt.sha256);
  const provider = new MachineOfficialPluginCatalog({
    loadCatalog: async () => {
      throw new Error('browser fixture is offline');
    },
    bundledEntries: OFFICIAL_BUNDLED_CATALOG_ENTRIES,
    validateCatalog: validatePluginCatalog,
  });
  const catalog = new OfficialPluginManagerCatalogAdapter(provider, OFFICIAL_BUNDLED_MANIFESTS);
  const icon = definition.manifest.icon;
  const assetRoot = await mkdtemp(join(tmpdir(), 'f202-selected-icon-'));
  let iconBytes;
  try {
    const locator = new FilesystemVerifiedPluginPackageLocator(assetRoot);
    const file = await locator.readArchiveStaticFile(entry.packageDigest, bytes, (manifest) => {
      assert.deepEqual(manifest, definition.manifest);
      assert.equal(typeof icon, 'object', 'Dot must declare a package image for this regression');
      return icon.src;
    });
    assert.ok(file.bytes);
    iconBytes = file.bytes;
  } finally {
    await rm(assetRoot, { recursive: true, force: true });
  }
  return {
    manifest: definition.manifest,
    digest: entry.packageDigest,
    catalog,
    entry,
    iconBytes,
    proof: {
      source: 'BUNDLED_PLUGIN_DEFINITIONS -> CHATGPT_DOT_PLUGIN_MANIFEST',
      catalogId: entry.catalogId,
      pluginId: entry.pluginId,
      version: entry.version,
      packageDigest: entry.packageDigest,
      archiveSha256,
      manifestIcon: icon,
    },
  };
}

/** Assert real Manager output is bound to the selected package, including its icon projection. */
export function assertSelectedPackageBound(selection, pkg, listing) {
  assert.equal(pkg.pluginId, selection.manifest.pluginId);
  assert.equal(pkg.version, selection.manifest.version);
  assert.equal(pkg.packageDigest, selection.digest);
  assert.deepEqual(pkg.manifest, selection.manifest);
  const listed = listing.plugins.find((item) => item.pluginId === pkg.pluginId);
  assert.ok(listed, 'an empty/fake package list cannot certify the Host selection');
  assert.equal(listed.installedVersion, pkg.version);
  assert.equal(listed.packageDigest, pkg.packageDigest);
  const icon = selection.manifest.icon;
  assert.deepEqual(
    listed.icon,
    typeof icon === 'object'
      ? { ...icon, src: `/api/plugin-manager/plugins/${encodeURIComponent(pkg.pluginId)}/icon` }
      : icon,
  );
  return listed;
}

/** A hypothetical next release changes icon bytes in memory; this does not install or publish a package. */
export async function changeSelectedPackageIcon(selection, inventory, manager, beforePackage) {
  const chosen = (await inventory.snapshot()).instances[0].address;
  const core = selection.manifest.version.split('-')[0].split('.');
  const manifest = {
    ...selection.manifest,
    version: `${core[0]}.${core[1]}.${BigInt(core[2]) + 1n}-avatar-fixture`,
    icon: { type: 'svg', src: 'assets/avatar-fixture-changed.svg' },
  };
  const digest = `sha512-${createHash('sha512').update(JSON.stringify(manifest)).digest('base64')}`;
  const pkg = { ...beforePackage, packageDigest: digest, version: manifest.version, manifest };
  await inventory.transaction(async (tx) => {
    await tx.packages.put(pkg);
    const instance = await tx.instances.get('pi_dot');
    assert.ok(instance);
    await tx.instances.put({ ...instance, packageDigest: digest, lifecycleRevision: instance.lifecycleRevision + 1 });
  });
  const listing = await manager.list();
  assertSelectedPackageBound({ ...selection, manifest, digest }, pkg, listing);
  assert.deepEqual((await inventory.snapshot()).instances[0].address, chosen);
  const iconBytes = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" fill="#bc2847"/></svg>',
  );
  return {
    pkg,
    listing,
    iconBytes,
    chosen,
    proof: {
      notAPublishedRelease: true,
      version: manifest.version,
      packageDigest: digest,
      manifestIcon: manifest.icon,
    },
  };
}

export async function recordSelectedPackageProof(
  path,
  { selection, beforeListing, changed, beforeIconSha256, projections },
) {
  for (const projection of projections) {
    for (const target of [projection.targets[0], projection.knownTargets[0]]) {
      assert.equal(target.id, 'pi_dot');
      assert.equal(target.pluginId, selection.manifest.pluginId);
      assert.equal(target.addressIcon, changed.chosen.icon);
      assert.deepEqual(target.icon, { type: 'png', src: changed.chosen.icon });
    }
  }
  await writeFile(
    path,
    JSON.stringify(
      {
        selected: selection.proof,
        before: beforeListing.plugins,
        targetsBefore: projections[0],
        iconBytes: {
          beforeSha256: beforeIconSha256,
          afterSha256: createHash('sha256').update(changed.iconBytes).digest('hex'),
        },
        simulatedIconChange: changed.proof,
        after: changed.listing.plugins,
        targetsAfter: projections[1],
        instanceId: 'pi_dot',
        addressUnchanged: changed.chosen,
      },
      null,
      2,
    ) + '\n',
  );
}
