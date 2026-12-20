import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { FilesystemVerifiedPluginPackageLocator } from '../../../dist/domains/plugin/external-runtime/filesystem-package-locator.js';
import { readVerifiedPackageConsoleFiles } from '../../../dist/domains/plugin/external-runtime/package-static-file.js';
import {
  HostInventoryControlPlane,
  MemoryPluginInventoryStore,
} from '../../../dist/domains/plugin/host-inventory/index.js';
import { LEGACY_BUNDLED_MANIFESTS } from '../../../dist/domains/plugin/legacy-bundled-manifests.js';
import { StaticOfficialPluginCatalog } from '../../../dist/domains/plugin/manager/official-catalog-provider.js';
import { PluginManagerService } from '../../../dist/domains/plugin/manager/plugin-manager-service.js';
import { PluginManagerPackageAssetService } from '../../../dist/domains/plugin/manager/plugin-package-assets.js';
import { bundledManifestDigest } from '../../../dist/domains/plugin/official-catalog.js';
import { registerPluginManagerReadRoutes } from '../../../dist/routes/plugin-manager-read-routes.js';

const exec = promisify(execFile);

async function fixture(context, hasConsole, manifestOverrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pdl-persistent-console-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const manifest = {
    pluginId: 'official.console-fixture',
    name: 'Console Fixture',
    contractVersion: '0.1.0',
    version: '1.0.0',
    features: [{ id: 'source', name: 'Source', resources: [], capabilities: ['messaging.send'] }],
    runtime: { transport: 'builtin' },
    ...manifestOverrides,
  };
  await mkdir(join(root, 'package', 'console', 'i18n'), { recursive: true });
  await writeFile(join(root, 'package', 'manifest.json'), JSON.stringify(manifest));
  if (hasConsole) {
    await writeFile(join(root, 'package', 'console', 'pdl.yaml'), 'id: fixture\nns: fixture\n');
    await writeFile(join(root, 'package', 'console', 'i18n', 'en.yaml'), 'title: Fixture\n');
  }
  await exec('tar', ['-czf', 'package.tgz', 'package'], { cwd: root });
  const bytes = await readFile(join(root, 'package.tgz'));
  const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const packages = new FilesystemVerifiedPluginPackageLocator(root);
  const artifactRoot = packages.packageRoot(digest);
  const archive = join(artifactRoot, 'package.tgz');
  await mkdir(artifactRoot);
  await writeFile(archive, bytes);
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  const services = () => {
    const readInstalledConsoleFiles = context.mock.fn(packages.readInstalledConsoleFiles.bind(packages));
    const assets = new PluginManagerPackageAssetService({
      inventory,
      packages: {
        resolveInstalledPackage: packages.resolveInstalledPackage.bind(packages),
        readInstalledConsoleFiles,
      },
      packagesRoot: root,
      catalog: new StaticOfficialPluginCatalog([]),
    });
    const manager = new PluginManagerService({
      inventory,
      catalog: {
        snapshot: async () => ({
          status: 'fresh',
          refreshedAt: 1,
          candidates: [
            {
              catalogId: 'console-fixture',
              pluginId: manifest.pluginId,
              packageName: '@clowder-ai/console-fixture',
              version: manifest.version,
              packageDigest: digest,
              displayName: manifest.name,
              ownerAuthRequired: false,
            },
          ],
        }),
      },
      consoleFiles: (pluginId) => assets.readConsole(pluginId),
      consolePdl: (packageDigest) => assets.readConsolePdl(packageDigest),
    });
    const listed = async () => {
      const { plugins } = await manager.list();
      assert.equal(plugins[0]?.artifact, 'installed');
      return plugins[0]?.consolePdl;
    };
    return { assets, manager, readInstalledConsoleFiles, listed };
  };
  return { archive, artifactRoot, bytes, control, digest, pluginId: manifest.pluginId, services };
}

test('the manifest-only Collective registration has an empty index while archive-backed Companion is verified', async (context) => {
  const { archive, control, digest, pluginId, services } = await fixture(context, true, {
    pluginId: 'official.companion.personal-chrome',
    version: '0.1.0-fork.2',
  });
  const manifest = LEGACY_BUNDLED_MANIFESTS.find((candidate) => candidate.pluginId === 'official.collective-connector');
  assert.ok(manifest);
  const legacyDigest = bundledManifestDigest(manifest);
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: legacyDigest,
    expectedPackageDigest: legacyDigest,
  });

  const { manager, readInstalledConsoleFiles } = services();
  const app = Fastify();
  context.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner-user';
  });
  registerPluginManagerReadRoutes(app, { manager });
  const readIndex = (id) => app.inject(`/api/plugin-manager/pdl/${id}/index`);

  const legacy = await readIndex(manifest.pluginId);
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.deepEqual(legacy.json(), { fragment: null });
  assert.equal(readInstalledConsoleFiles.mock.callCount(), 0);

  const companion = await readIndex(pluginId);
  assert.equal(companion.statusCode, 200, companion.body);
  assert.equal(companion.json().fragment.id, 'fixture');
  assert.equal(readInstalledConsoleFiles.mock.calls[0]?.arguments[0], digest);

  await rename(archive, `${archive}.offline`);
  const missingArchive = await readIndex(pluginId);
  assert.equal(missingArchive.statusCode, 500);
  assert.equal(missingArchive.json().code, 'PLUGIN_MANAGER_FAILED');
});

test('a Collective archive with the same manifest and a different digest still requires verification', async (context) => {
  const manifest = LEGACY_BUNDLED_MANIFESTS.find((candidate) => candidate.pluginId === 'official.collective-connector');
  assert.ok(manifest);
  const { archive, digest, pluginId, services } = await fixture(context, true, manifest);
  assert.notEqual(digest, bundledManifestDigest(manifest));
  const { assets, readInstalledConsoleFiles } = services();
  await rename(archive, `${archive}.offline`);
  await assert.rejects(assets.readConsole(pluginId), { code: 'PACKAGE_AUTHORITY_MISMATCH' });
  assert.equal(readInstalledConsoleFiles.mock.callCount(), 1);
});

test('a manifest-only Collective install recorded by the catalog requires no archive for its index', async (context) => {
  const manifest = LEGACY_BUNDLED_MANIFESTS.find((candidate) => candidate.pluginId === 'official.collective-connector');
  assert.ok(manifest);
  const { control, services } = await fixture(context, false);
  const digest = bundledManifestDigest(manifest);
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
    provenance: { kind: 'catalog', catalogId: 'collective-connector', packageName: '@clowder-ai/collective-connector' },
  });
  const { manager, readInstalledConsoleFiles } = services();
  assert.deepEqual(await manager.pdlIndex(manifest.pluginId), { fragment: null });
  assert.equal(readInstalledConsoleFiles.mock.callCount(), 0);
});

test('a legacy digest does not exempt a different stored manifest from archive verification', async (context) => {
  const manifest = LEGACY_BUNDLED_MANIFESTS.find((candidate) => candidate.pluginId === 'official.collective-connector');
  assert.ok(manifest);
  const { control, services } = await fixture(context, false);
  const digest = bundledManifestDigest(manifest);
  await control.installPackage({
    manifest: { ...manifest, name: 'Unexpected stored name' },
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  const { assets, readInstalledConsoleFiles } = services();
  await assert.rejects(assets.readConsole(manifest.pluginId), { code: 'PACKAGE_AUTHORITY_MISMATCH' });
  assert.equal(readInstalledConsoleFiles.mock.callCount(), 1);
});

for (const hasConsole of [true, false]) {
  test(`a process restart reuses a verified ${hasConsole ? 'present' : 'absent'} Console receipt without rescanning`, async (context) => {
    const { archive, artifactRoot, bytes, digest, pluginId, services } = await fixture(context, hasConsole);
    const initial = services();
    assert.equal(await initial.listed(), 'unknown');
    const expected = await initial.assets.readConsole(pluginId);
    assert.equal(initial.readInstalledConsoleFiles.mock.callCount(), 1);
    assert.equal(Boolean(expected.pdl), hasConsole);
    const cache = JSON.parse(await readFile(join(artifactRoot, 'console-cache.v1.json'), 'utf8'));
    assert.equal(cache.hasConsole, hasConsole);
    assert.equal(cache.packageDigest, digest);

    const restarted = services();
    assert.deepEqual(await restarted.assets.readConsole(pluginId), expected);
    assert.equal(restarted.readInstalledConsoleFiles.mock.callCount(), 0);
    assert.equal(await restarted.listed(), hasConsole ? 'present' : 'none');

    const changed = Buffer.from(bytes);
    changed[4] = (changed[4] ?? 0) ^ 1;
    await writeFile(archive, changed);
    const next = services();
    assert.equal(await next.assets.readConsolePdl(digest), 'unknown');
    await assert.rejects(next.assets.readConsole(pluginId), { code: 'PACKAGE_AUTHORITY_MISMATCH' });
  });
}

test('an altered cached translation is discarded and read again from the verified archive', async (context) => {
  const { artifactRoot, pluginId, services } = await fixture(context, true);
  const initial = services();
  const expected = await initial.assets.readConsole(pluginId);
  const cache = join(artifactRoot, 'console-cache.v1.json');
  const data = await readFile(cache, 'utf8');
  await writeFile(cache, data.replace('"title":"Fixture"', '"title":"Old translation"'));

  const next = services();
  assert.deepEqual(await next.assets.readConsole(pluginId), expected);
  assert.equal(next.readInstalledConsoleFiles.mock.callCount(), 1);
});

test('verified Console files are streamed without staging and a mismatched digest is rejected', async (context) => {
  const { archive, artifactRoot, digest } = await fixture(context, true);
  const input = { artifactRoot, packagesRoot: archive, packageDigest: digest };
  const result = await readVerifiedPackageConsoleFiles(input);
  assert.ok(result.files.has('pdl.yaml'));
  const mismatched = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  await assert.rejects(readVerifiedPackageConsoleFiles({ ...input, packageDigest: mismatched }), {
    code: 'PACKAGE_AUTHORITY_MISMATCH',
  });
});
