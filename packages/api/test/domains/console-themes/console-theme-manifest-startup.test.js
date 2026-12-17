import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import threads from 'node:worker_threads';
import { listPackages, readPackage, themeRoots } from '../../../dist/domains/console-themes/packages.js';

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

test('caches a small theme without starting a worker and offloads a larger replacement', async (t) => {
  const roots = await fixture(t);
  const dir = join(roots.custom, 'personal');
  const manifest = join(dir, 'theme.yaml');
  await mkdir(dir, { recursive: true });
  await writeFile(manifest, `${header('personal')}pdl: {views: {}}\n`);
  const Worker = threads.Worker;
  let workerStarts = 0;
  t.mock.method(
    threads,
    'Worker',
    class extends Worker {
      constructor(...args) {
        super(...args);
        workerStarts++;
      }
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const small = await readPackage(roots, 'personal');
  assert.strictEqual((await readPackage(roots, 'personal')).pdl, small.pdl);
  assert.equal(workerStarts, 0);

  const blob = 'x'.repeat(1_300_000);
  await writeFile(manifest, `${header('personal', 'large')}pdl:\n  blob: ${blob}\n`);
  const large = await readPackage(roots, 'personal');
  assert.equal(large.version, 'large');
  assert.equal(large.pdl.blob, blob);
  assert.strictEqual((await readPackage(roots, 'personal')).pdl, large.pdl);
  assert.equal(workerStarts, 1);
});

test('exposes defaultSelected only for built-in packages and strips it from custom packages', async (t) => {
  const roots = await fixture(t);
  await mkdir(join(roots.builtin, 'default-pack'), { recursive: true });
  await mkdir(join(roots.custom, 'custom-pack'), { recursive: true });
  await writeFile(
    join(roots.builtin, 'default-pack', 'theme.yaml'),
    `${header('default-pack')}defaultSelected: true\npdl: {views: {}}\n`,
  );
  await writeFile(
    join(roots.custom, 'custom-pack', 'theme.yaml'),
    `${header('custom-pack')}defaultSelected: true\npdl: {views: {}}\n`,
  );

  assert.deepEqual(await listPackages(roots), [
    { ...identity('default-pack'), defaultSelected: true, builtin: true },
    identity('custom-pack'),
  ]);
  assert.equal((await readPackage(roots, 'default-pack')).defaultSelected, true);
  assert.equal((await readPackage(roots, 'custom-pack')).defaultSelected, undefined);
});

test('skips empty and broken package folders while listing healthy built-in and custom themes', async (t) => {
  const roots = await fixture(t);
  await mkdir(join(roots.builtin, 'healthy'), { recursive: true });
  await writeFile(join(roots.builtin, 'healthy', 'theme.yaml'), `${header('healthy')}pdl: {views: {}}\n`);
  await mkdir(join(roots.builtin, 'empty'), { recursive: true });
  await mkdir(join(roots.custom, 'broken'), { recursive: true });
  await writeFile(join(roots.custom, 'broken', 'theme.yaml'), 'id: [not-a-string\n');
  await mkdir(join(roots.custom, 'personal'), { recursive: true });
  await writeFile(join(roots.custom, 'personal', 'theme.yaml'), `${header('personal')}pdl: {views: {}}\n`);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  t.after(() => t.mock.restoreAll());

  assert.deepEqual(await listPackages(roots), [{ ...identity('healthy'), builtin: true }, identity('personal')]);
  assert.equal(warnings.length, 2);
  assert.match(warnings.join('\n'), /skipping unreadable package/);
});
