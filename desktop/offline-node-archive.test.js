const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const desktop = __dirname;
const read = (relative) => fs.readFileSync(path.join(desktop, relative), 'utf8');

test('offline cache locks the Node runtime archive and build consumes it before network download', () => {
  const lock = JSON.parse(read('runtime-middleware.json')).node;
  assert.equal(lock.version, '24.21.0');
  assert.equal(lock.archiveFile, 'node-v24.21.0-win-x64.zip');
  assert.equal(lock.archiveBytes, 37618919);
  assert.equal(lock.archiveSha256, '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541');
  assert.equal(lock.downloadUrl, 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-win-x64.zip');

  const prepare = read('scripts/prepare-offline-cache.ps1');
  assert.match(read('scripts/offline-cache.ps1'), /function Test-ClowderFileMatches\b/);
  assert.doesNotMatch(prepare, /function Test-ClowderFileMatches\b/, 'shared helper must have a single definition');
  assert.match(prepare, /\$nodeName = \[string\]\$lock\.node\.archiveFile/);
  assert.match(prepare, /node = \[ordered\]@\{/);
  assert.match(
    prepare,
    /\$zipItems = @\('checksums\.json', \$redisName, \$electronName, \$pnpmName, \$nodeName, \$winRelease\)/,
  );

  const preflight = read('scripts/offline-cache.ps1');
  assert.match(preflight, /Node\.js offline archive \+ hash/);
  assert.match(preflight, /Assert-ClowderChecksumEntry -CacheDir \$OfflineCacheDir -Kind 'node'/);

  const build = read('scripts/build-desktop.ps1');
  const offlineHelperAt = build.indexOf('offline-cache.ps1');
  const fileMatchesAt = build.indexOf('Test-ClowderFileMatches');
  assert.ok(
    offlineHelperAt >= 0 && fileMatchesAt > offlineHelperAt,
    'build-deploy must dot-source the helper before calling it',
  );
  assert.match(build, /Using verified offline Node archive:/);
  assert.match(build, /Test-ClowderFileMatches -Path \$cachedNodeZip/);
  assert.match(build, /provide -OfflineCacheDir|Provide -OfflineCacheDir/);

  // Guard against another helper defined only in prepare-offline-cache.ps1
  // being called from build-desktop.ps1 without dot-sourcing that file.
  const functionNames = (source) => [...source.matchAll(/^\s*function\s+([A-Za-z][\w-]+)/gm)].map((m) => m[1]);
  const shared = new Set(functionNames(read('scripts/offline-cache.ps1')));
  const localBuild = new Set(functionNames(build));
  const prepareOnly = functionNames(prepare).filter((name) => !shared.has(name));
  const missing = prepareOnly.filter(
    (name) => !localBuild.has(name) && new RegExp(`\\b${name.replaceAll('-', '\\-')}\\b`).test(build),
  );
  assert.deepEqual(missing, [], 'build-desktop must not call prepare-only helpers without sharing/dot-sourcing them');
});
