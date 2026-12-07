import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fetchOfficialPackageArchive } from '../dist/domains/plugin/bundled-package-source.js';
import { HostInventoryControlPlane } from '../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/stores.js';
import {
  OFFICIAL_BUNDLED_CATALOG_ENTRIES,
  OFFICIAL_BUNDLED_MANIFESTS,
  OFFICIAL_PLUGIN_CATALOG,
} from '../dist/domains/plugin/official-catalog.js';
import { OfficialPluginPackageInstaller } from '../dist/domains/plugin/official-package-installer.js';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

// This Host registers no bundled archive (ChatGPT dot, the last one, was retired on 2026-12-06).
// The admission boundaries below still hold for any entry a caller could construct.
const unregisteredBundledEntry = {
  catalogId: 'fixture-bundled',
  packageName: '@fixture/bundled',
  pluginId: 'fixture.bundled',
  distribution: 'bundled',
  bundledFormat: 'archive',
  version: '1.0.0',
  archiveUrl: 'builtin://fixture-bundled/1.0.0',
  packageDigest: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
};

test('the Host registers no bundled archive and the catalog lists none', () => {
  assert.deepEqual(OFFICIAL_BUNDLED_CATALOG_ENTRIES, []);
  assert.deepEqual(OFFICIAL_BUNDLED_MANIFESTS, []);
});

test('unknown identities, versions, digests and caller-selected paths cannot select a bundled archive', async () => {
  const entry = unregisteredBundledEntry;
  for (const delta of [
    {},
    { catalogId: '../fixture-bundled' },
    { pluginId: 'unknown.builtin' },
    { version: '99.0.0' },
    { packageDigest: `sha512-${Buffer.alloc(64).toString('base64')}` },
    { archiveUrl: 'file:///etc/passwd' },
  ]) {
    await assert.rejects(fetchOfficialPackageArchive({ ...entry, ...delta }), /does not register/);
  }
});

test('unknown bundled archive registration is denied even when an injected fetcher would supply bytes', async () => {
  const unknown = { ...unregisteredBundledEntry, pluginId: 'unknown.builtin' };
  const root = await mkdtemp(join(tmpdir(), 'f322-bundled-unregistered-'));
  roots.push(root);
  const store = new MemoryPluginInventoryStore();
  let fetched = false;
  const installer = new OfficialPluginPackageInstaller({
    inventory: new HostInventoryControlPlane(store),
    packagesRoot: root,
    catalog: [unknown],
    fetchArchive: async () => {
      fetched = true;
      return Buffer.alloc(0);
    },
  });
  await assert.rejects(
    installer.install(unknown.catalogId, { version: unknown.version, packageDigest: unknown.packageDigest }),
    (error) => error instanceof Error && 'code' in error && error.code === 'INVALID_PACKAGE_SCHEMA',
  );
  assert.equal(fetched, false);
  assert.equal((await store.snapshot()).instances.length, 0);
});

test('the shared registry downloader retains its npm HTTPS boundary', async () => {
  const entry = OFFICIAL_PLUGIN_CATALOG.find((candidate) => candidate.distribution === 'registry');
  assert.ok(entry);
  await assert.rejects(fetchOfficialPackageArchive({ ...entry, archiveUrl: 'file:///etc/passwd' }));
  await assert.rejects(fetchOfficialPackageArchive({ ...entry, archiveUrl: 'https://example.invalid/plugin.tgz' }));
});

for (const layout of ['src', 'dist']) {
  test(`real ${layout} reads built archives from outside the source cwd`, async () => {
    const provider = new URL(
      `../${layout}/domains/plugin/bundled-package-source.${layout === 'src' ? 'ts' : 'js'}`,
      import.meta.url,
    ).href;
    const catalog = new URL(
      `../${layout}/domains/plugin/official-catalog.${layout === 'src' ? 'ts' : 'js'}`,
      import.meta.url,
    ).href;
    const code =
      `const {fetchOfficialPackageArchive}=await import(${JSON.stringify(provider)});` +
      `const {OFFICIAL_PLUGIN_CATALOG}=await import(${JSON.stringify(catalog)});` +
      `const {createHash}=await import('node:crypto');const rows=[];` +
      `for(const row of OFFICIAL_PLUGIN_CATALOG.filter(x=>x.bundledFormat==='archive')){` +
      `const bytes=await fetchOfficialPackageArchive(row);rows.push({id:row.pluginId,bytes:bytes.length,` +
      `digest:'sha512-'+createHash('sha512').update(bytes).digest('base64')});}` +
      `process.stdout.write(JSON.stringify(rows));`;
    const consumerRoot = await mkdtemp(join(tmpdir(), 'f322-bundled-consumer-'));
    roots.push(consumerRoot);
    const consumer = join(consumerRoot, 'consumer.mjs');
    await writeFile(consumer, code);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        ...(layout === 'src' ? ['--import', new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href] : []),
        consumer,
      ],
      {
        cwd: tmpdir(),
      },
    );
    const rows = JSON.parse(stdout);
    assert.equal(rows.length, OFFICIAL_BUNDLED_CATALOG_ENTRIES.length);
    for (const row of rows) {
      const expected = OFFICIAL_PLUGIN_CATALOG.find((entry) => entry.pluginId === row.id);
      assert.ok(expected);
      assert.equal(row.digest, expected.packageDigest);
      const bytes = await fetchOfficialPackageArchive(expected);
      assert.equal(row.bytes, bytes.length);
      assert.equal(row.digest, `sha512-${createHash('sha512').update(bytes).digest('base64')}`);
    }
  });
}

// The release contract includes canonical manifest + asset bytes + generated SRI.
test('shipped bundled artifacts match their canonical producer inputs', async () => {
  const script = new URL('../scripts/copy-bundled-plugin-packages.mjs', import.meta.url);
  await promisify(execFile)(process.execPath, [fileURLToPath(script), '--check'], {
    cwd: new URL('..', import.meta.url),
    windowsHide: true,
  });
});
