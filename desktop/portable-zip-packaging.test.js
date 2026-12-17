'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const script = readFileSync(path.join(__dirname, 'scripts/build-desktop.ps1'), 'utf8');
const offlineCache = readFileSync(path.join(__dirname, 'scripts/offline-cache.ps1'), 'utf8');
const step6 = script.slice(script.indexOf('# Step 6:'), script.indexOf('# Step 7:'));
const step8 = script.slice(script.indexOf('# Step 8:'), script.indexOf('# Step 9:'));

test('portable zip packaging streams with tar.exe and keeps a fallback', () => {
  assert.match(script, /Get-Command tar\.exe/);
  assert.match(script, /& \$tarExe\.Source -a -c -f \$zipPath -C \$staging \./);
  assert.match(script, /Compress-Archive -Path "\$staging\\\*"/);
  assert.match(script, /Portable zip did not produce output/);
});

test('Step 6 keeps build identity and deploy-api checks when installer archives are skipped', () => {
  assert.match(step6, /foreach \(\$stamp in @\('api\/dist\/\.build-commit', 'web\/\.next\/\.build-commit'\)\)/);
  for (const stamp of ['api/dist/.build-commit', 'web/.next/.build-commit']) {
    assert.ok(step6.includes(`'${stamp}'`), `Step 6 must reconcile ${stamp}`);
  }
  const gateStart = step6.indexOf('if (-not $SkipInstaller) {');
  assert.ok(gateStart > 0, 'Step 6 must gate installer-only archive packaging with -SkipInstaller');
  const checksStart = step6.indexOf('$requiredDeployApiFiles = @(');
  assert.ok(checksStart > 0 && checksStart < gateStart, 'deploy-api file checks must run in both modes');
  for (const file of [
    'dist/index.desktop.js',
    'dist/agent-hooks/index.desktop.js',
    'dist/.startup-read-ahead.json',
    'dist/scripts/agy-account-login.js',
    'dist/scripts/kimi-account-login.js',
    'dist/native/ClowderJobInterop.dll',
  ]) {
    assert.ok(
      step6.slice(checksStart, gateStart).includes(`'${file}'`),
      `Step 6 must require ${file} even when -SkipInstaller is passed`,
    );
  }
  const gateEnd = step6.indexOf('} else {', gateStart);
  assert.ok(gateEnd > gateStart, 'Step 6 must keep an explicit skip branch');
  const archiveBlock = step6.slice(gateStart, gateEnd);
  assert.match(archiveBlock, /\$archiveDir = Join-Path \$bundledDir "archives"/);
  assert.match(archiveBlock, /create-runtime-archive\.mjs/);
  assert.match(archiveBlock, /verify-runtime-archives\.mjs/);
  const skipBlock = step6.slice(gateEnd);
  assert.doesNotMatch(skipBlock, /\$archiveDir = Join-Path \$bundledDir "archives"/);
  assert.doesNotMatch(skipBlock, /verify-runtime-archives\.mjs/);
});

test('Step 8 stages portable installer, config and lifecycle scripts', () => {
  const start = step8.indexOf('$scriptsDir = Join-Path $staging "scripts"');
  const end = step8.indexOf('# Assets');
  assert.ok(start >= 0 && end > start, 'Step 8 scripts copy block not found');
  const copyBlock = step8.slice(start, end);
  for (const name of [
    'post-install-offline.ps1',
    'generate-desktop-config.ps1',
    'sync-agent-hooks-offline.mjs',
    'stop-installed-desktop.ps1',
    'resolve-install-path.ps1',
    'configure-desktop-instance.ps1',
    'uninstall-cleanup.cjs',
    'install-clowder.ps1',
    'install-clowder.bat',
  ]) {
    assert.ok(copyBlock.includes(`"${name}"`), `Step 8 must stage ${name}`);
  }
});

test('Step 8 verifies the optional team defaults policy reaches the portable zip', () => {
  const apiCopyIdx = step8.search(/Copy-ToStaging \(Join-Path \$deployRoot "api"\)\s+"packages\\api"/);
  const guardIdx = step8.indexOf('team-defaults-policy.json');
  const webCopyIdx = step8.search(/Copy-ToStaging \(Join-Path \$deployRoot "web"\)\s+"packages\\web"/);
  assert.ok(apiCopyIdx >= 0, 'Step 8 must copy the whole deployRoot api tree');
  assert.ok(
    guardIdx > apiCopyIdx && guardIdx < webCopyIdx,
    'team-defaults-policy guard must follow the api copy and precede the web copy',
  );
  assert.match(step8, /Portable zip staging is missing packages\\api\\bundled\\team-defaults-policy\.json/);
  assert.match(step8, /Get-FileHash -LiteralPath \$deployApiPolicy/);
  assert.match(step8, /Get-FileHash -LiteralPath \$stagedApiPolicy/);
});

test('offline preflight accepts -SkipInstaller and relaxes only the Inno Setup check', () => {
  const preflight = offlineCache.slice(
    offlineCache.indexOf('function Invoke-ClowderOfflinePreflight'),
    offlineCache.indexOf('function Write-ClowderPreflightReport'),
  );
  assert.match(preflight, /\[switch\]\$SkipInstaller/);
  assert.match(preflight, /'Inno Setup \+ ChineseSimplified\.isl' \$true 'skipped \(-SkipInstaller/);
  assert.match(preflight, /Find-ClowderInnoSetup/);
  assert.match(preflight, /'Inno Setup \+ ChineseSimplified\.isl' \$innoReady \$innoDetail/);
  assert.match(
    script,
    /Invoke-ClowderOfflinePreflight -ProjectRoot \$ProjectRoot -OfflineCacheDir \$OfflineCacheDir -SkipInstaller:\$SkipInstaller/,
  );
});
