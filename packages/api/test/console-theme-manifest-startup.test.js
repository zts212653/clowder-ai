import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listPackages, readPackage, themeRoots } from '../dist/domains/console-themes/packages.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'theme-manifests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return themeRoots(root, join(root, 'builtin'));
}

const identity = (id, version = 'one') => ({ id, name: id, version, contractVersion: 'v1' });
const header = (id, version) =>
  Object.entries(identity(id, version))
    .map(([key, value]) => `${key}: ${value}\n`)
    .join('');

test('lists a 1.3 MB package from its header and supports identity fields after pdl', async (t) => {
  const roots = await fixture(t);
  await mkdir(join(roots.builtin, 'large'), { recursive: true });
  await mkdir(join(roots.custom, 'late'), { recursive: true });
  // A broken body would fail full YAML decoding. The catalog only needs the valid identity.
  await writeFile(
    join(roots.builtin, 'large', 'theme.yaml'),
    `${header('large')}pdl:\n  blob: ${'x'.repeat(1_300_000)}\n  broken: [\n`,
  );
  await writeFile(join(roots.custom, 'late', 'theme.yaml'), `pdl: {views: {}}\n${header('late')}`);

  assert.deepEqual(await listPackages(roots), [{ ...identity('large'), builtin: true }, identity('late')]);
});

test('reuses custom package metadata and the parsed manifest; a changed file refreshes both', async (t) => {
  const roots = await fixture(t);
  const dir = join(roots.custom, 'personal');
  const manifest = join(dir, 'theme.yaml');
  await mkdir(dir, { recursive: true });
  await writeFile(manifest, `${header('personal')}pdl: {views: {}}\n`);
  let manifestReads = 0;
  const open = fs.open;
  t.mock.method(fs, 'open', (...args) => {
    if (args[0] === manifest) manifestReads++;
    return open(...args);
  });
  const readFile = fs.readFile;
  t.mock.method(fs, 'readFile', (...args) => {
    if (args[0] === manifest) manifestReads++;
    return readFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.deepEqual(await listPackages(roots), [identity('personal')]);
  const firstCatalogReads = manifestReads;
  assert.deepEqual(await listPackages(roots), [identity('personal')]);
  assert.equal(manifestReads, firstCatalogReads);

  assert.equal((await readPackage(roots, 'personal')).version, 'one');
  const firstPackageReads = manifestReads;
  assert.equal((await readPackage(roots, 'personal')).version, 'one');
  assert.equal(manifestReads, firstPackageReads);

  await writeFile(manifest, `${header('personal', 'second')}pdl: {views: {home: {}}}\n`);
  assert.deepEqual(await listPackages(roots), [identity('personal', 'second')]);
  assert.deepEqual((await readPackage(roots, 'personal')).pdl, { views: { home: {} } });
});
