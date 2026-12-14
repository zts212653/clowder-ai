const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  assertVersionProvenance,
  resolveReleaseVersion,
  stageRootPackage,
} = require('./scripts/release-version-policy.mjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-version-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'desktop/package.json'), JSON.stringify({ name: 'desktop', version: '1.14.0' }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', version: '0.1.0' }, null, 2));
  return root;
}

test('release version is CATCAFE_VERSION first, then desktop/package.json', (t) => {
  const root = fixture(t);
  const desktopPackagePath = path.join(root, 'desktop/package.json');
  assert.equal(resolveReleaseVersion({ desktopPackagePath }), '1.14.0');
  assert.equal(resolveReleaseVersion({ envVersion: '1.15.0-rc.1', desktopPackagePath }), '1.15.0-rc.1');
  assert.throws(
    () => resolveReleaseVersion({ envVersion: 'v1.15.0', desktopPackagePath }),
    /semver-like/,
  );
});

test('staging writes the release version without touching the source package', (t) => {
  const root = fixture(t);
  const source = path.join(root, 'package.json');
  const before = fs.readFileSync(source, 'utf8');
  const output = path.join(root, 'dist/build-staging/package.json');
  stageRootPackage({ sourcePath: source, version: '1.15.0', outputPath: output });
  assert.equal(fs.readFileSync(source, 'utf8'), before, 'the repository package.json must remain unchanged');
  const staged = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.equal(staged.version, '1.15.0');
  assert.equal(staged.name, 'root');
  assert.notEqual(fs.readFileSync(output)[0], 0xef, 'staged JSON must be BOM-free');
});

test('provenance accepts matching installer, portable, manifest, desktop config and installed package', (t) => {
  const root = fixture(t);
  const version = '1.14.0';
  const installer = path.join(root, 'dist', `ClowderAI-Setup-${version}.exe`);
  const portable = path.join(root, 'dist', `ClowderAI-${version}.zip`);
  const manifest = path.join(root, 'dist/build-manifest.json');
  const desktopConfig = path.join(root, 'installed/.cat-cafe/desktop-config.json');
  const installedPackage = path.join(root, 'installed/package.json');
  const stagedPackage = path.join(root, 'dist/build-staging/package.json');
  fs.writeFileSync(installer, '');
  fs.writeFileSync(portable, '');
  fs.mkdirSync(path.dirname(desktopConfig), { recursive: true });
  fs.mkdirSync(path.dirname(installedPackage), { recursive: true });
  fs.mkdirSync(path.dirname(stagedPackage), { recursive: true });
  for (const file of [manifest, desktopConfig, installedPackage, stagedPackage]) {
    fs.writeFileSync(file, JSON.stringify({ version }));
  }
  assert.deepEqual(
    assertVersionProvenance({
      version,
      installerPath: installer,
      portablePath: portable,
      manifestPath: manifest,
      desktopConfigPath: desktopConfig,
      installedPackagePath: installedPackage,
      stagedPackagePath: stagedPackage,
      issPath: path.join(__dirname, 'installer/cat-cafe.iss'),
    }),
    { ok: true, version },
  );
});

test('provenance fails closed on a filename or JSON version mismatch', (t) => {
  const root = fixture(t);
  const version = '1.14.0';
  const manifest = path.join(root, 'dist/build-manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ version: '1.13.0' }));
  assert.throws(
    () =>
      assertVersionProvenance({
        version,
        installerPath: path.join(root, 'dist/ClowderAI-Setup-1.13.0.exe'),
        manifestPath: manifest,
      }),
    /installer name.*1\.13\.0.*manifest version 1\.13\.0 != 1\.14\.0/s,
  );
  fs.writeFileSync(manifest, JSON.stringify({ version }));
  fs.writeFileSync(path.join(root, 'installed-package.json'), JSON.stringify({ version: '0.1.0' }));
  assert.throws(
    () =>
      assertVersionProvenance({
        version,
        manifestPath: manifest,
        installedPackagePath: path.join(root, 'installed-package.json'),
      }),
    /installed package version 0\.1\.0 != 1\.14\.0/,
  );
});
