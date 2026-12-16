import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const buildReleaseScript = fileURLToPath(new URL('./scripts/build-release.ps1', import.meta.url));
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

function cleanEnvironment(overrides = {}) {
  const env = { ...process.env };
  delete env.PSModulePath;
  delete env.CLOWDER_TEST_RECEIPT;
  delete env.CLOWDER_TEST_DRIFT;
  delete env.CLOWDER_OFFLINE_CACHE;
  delete env.CLOWDER_MIDDLEWARE_CACHE;
  return { ...env, ...overrides };
}

function git(repo, ...args) {
  return run('git', ['-C', repo, ...args]);
}

function fakeBuildDesktop() {
  return [
    'param(',
    "    [ValidateSet('public', 'intern')][string]$FeedbackVariant = 'public',",
    '    [switch]$SkipPortableZip,',
    '    [switch]$SkipInstaller,',
    '    [string]$OfflineCacheDir,',
    '    [switch]$PreflightOnly',
    ')',
    '$ErrorActionPreference = "Stop"',
    '$worktree = (Get-Location).Path',
    '$head = (git rev-parse HEAD).Trim()',
    '$branch = (git rev-parse --abbrev-ref HEAD).Trim()',
    '$tracked = if (Test-Path -LiteralPath (Join-Path $worktree "tracked-local.txt")) { (Get-Content -LiteralPath (Join-Path $worktree "tracked-local.txt") -Raw).Trim() } else { "" }',
    '$receipt = [ordered]@{',
    '    WorkingDirectory = $worktree',
    '    Head = $head',
    '    Branch = $branch',
    '    IsDetached = ($branch -eq "HEAD")',
    '    DirtyFileExists = Test-Path -LiteralPath (Join-Path $worktree "local-dirty.txt")',
    '    TrackedFileIsBase = ($tracked -eq "base")',
    '    AdaptedFileExists = Test-Path -LiteralPath (Join-Path $worktree "adapted.txt")',
    '    AdaptedContent = if (Test-Path -LiteralPath (Join-Path $worktree "adapted.txt")) { (Get-Content -LiteralPath (Join-Path $worktree "adapted.txt") -Raw).Trim() } else { "" }',
    '    PreflightOnly = [bool]$PreflightOnly',
    '    SkipPortableZip = [bool]$SkipPortableZip',
    '    SkipInstaller = [bool]$SkipInstaller',
    '    FeedbackVariant = $FeedbackVariant',
    '    OfflineCacheDir = $OfflineCacheDir',
    '    PSVersion = $PSVersionTable.PSVersion.ToString()',
    '    PSEdition = [string]$PSVersionTable.PSEdition',
    '}',
    'if ($env:CLOWDER_TEST_DRIFT -eq "1") {',
    '    Set-Content -LiteralPath (Join-Path $worktree "drift.txt") -Value "drift" -Encoding ascii',
    '    git add drift.txt',
    '    git -c user.name="Fixture" -c user.email="fixture@example.invalid" -c commit.gpgsign=false commit --no-gpg-sign -m "simulate drift" | Out-Null',
    '    if ($LASTEXITCODE -ne 0) { throw "drift commit failed" }',
    '}',
    'if ($env:CLOWDER_TEST_RECEIPT) {',
    '    [IO.File]::WriteAllText($env:CLOWDER_TEST_RECEIPT, ($receipt | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))',
    '}',
    'if ($PreflightOnly) { Write-Output "fixture preflight PASS"; exit 0 }',
    '$dist = Join-Path $worktree "dist"',
    'if (-not (Test-Path -LiteralPath $dist)) { New-Item -ItemType Directory -Path $dist -Force | Out-Null }',
    '$installerRecord = $null',
    'if (-not $SkipInstaller) {',
    '    $installer = Join-Path $dist "ClowderAI-Setup-1.2.3.exe"',
    '    [IO.File]::WriteAllText($installer, ("fixture installer " + $head), [Text.UTF8Encoding]::new($false))',
    '    $installerItem = Get-Item -LiteralPath $installer',
    '    $installerRecord = [ordered]@{ path = "dist/ClowderAI-Setup-1.2.3.exe"; sizeBytes = $installerItem.Length; sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant() }',
    '}',
    '$portableRecord = $null',
    'if (-not $SkipPortableZip) {',
    '    $portable = Join-Path $dist "ClowderAI-1.2.3.zip"',
    '    [IO.File]::WriteAllText($portable, ("fixture portable " + $head), [Text.UTF8Encoding]::new($false))',
    '    $portableItem = Get-Item -LiteralPath $portable',
    '    $portableRecord = [ordered]@{ path = "dist/ClowderAI-1.2.3.zip"; sizeBytes = $portableItem.Length; sha256 = (Get-FileHash -LiteralPath $portable -Algorithm SHA256).Hash.ToLowerInvariant() }',
    '}',
    '$api = Join-Path $worktree "bundled\\deploy\\api"',
    'if (-not (Test-Path -LiteralPath $api)) { New-Item -ItemType Directory -Path $api -Force | Out-Null }',
    '[IO.File]::WriteAllText((Join-Path $api "fixture.txt"), "deployed", [Text.UTF8Encoding]::new($false))',
    '$manifest = [ordered]@{',
    '    schemaVersion = 1',
    '    sourceSha = $head',
    '    sourceBranch = $branch',
    '    version = "1.2.3"',
    '    feedbackVariant = $FeedbackVariant',
    '    diagnosticOnly = $false',
    '    skippedElectronBuild = $false',
    '    installer = $installerRecord',
    '    portableZip = $portableRecord',
    '}',
    '[IO.File]::WriteAllText((Join-Path $dist "build-manifest.json"), ($manifest | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))',
    'Write-Output "fixture build complete"',
    'exit 0',
  ].join('\n');
}

function fakeVerifier() {
  return [
    "import { existsSync } from 'node:fs';",
    'const [apiDir, variant] = process.argv.slice(2);',
    "if (!apiDir || !existsSync(apiDir) || !['public', 'intern'].includes(variant)) {",
    "  console.error('bad feedback args');",
    '  process.exit(2);',
    '}',
    'console.log(`fixture bundled feedback PASS variant=${variant}`);',
  ].join('\n');
}

function createFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'clowder-build-release-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo with spaces');
  const scripts = join(repo, 'desktop', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'build-release.ps1'), readFileSync(buildReleaseScript));
  writeFileSync(join(scripts, 'build-desktop.ps1'), fakeBuildDesktop());
  writeFileSync(join(scripts, 'verify-bundled-feedback.mjs'), fakeVerifier());
  writeFileSync(join(scripts, 'install-clowder.ps1'), '# fixture portable installer\n');
  writeFileSync(join(scripts, 'install-clowder.bat'), '@echo off\nrem fixture portable launcher\n');
  writeFileSync(join(repo, 'tracked-local.txt'), 'base\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture","private":true}\n');
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture Author');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '.');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--no-gpg-sign', '-m', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-b', 'adaptation');
  writeFileSync(join(repo, 'adapted.txt'), 'adapted local change\n');
  git(repo, 'add', 'adapted.txt');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--no-gpg-sign', '-m', 'local adaptation');
  const adaptSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', 'main');
  writeFileSync(join(repo, 'local-dirty.txt'), 'untracked local dirt\n');
  writeFileSync(join(repo, 'tracked-local.txt'), 'dirty\n');
  const outDir = join(base, 'out dir');
  const preflightOutDir = join(base, 'preflight out dir');
  const offlineDir = join(base, 'offline cache dir');
  mkdirSync(offlineDir);
  const tempRoot = join(base, 'temp work root with spaces');
  mkdirSync(tempRoot);
  return { base, repo, baseSha, adaptSha, outDir, preflightOutDir, offlineDir, tempRoot };
}

function invokeRelease(fixture, receiptPath, extraArgs, envOverrides = {}) {
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    join(fixture.repo, 'desktop', 'scripts', 'build-release.ps1'),
    '-HostRepoDir',
    fixture.repo,
    '-OfflineCacheDir',
    fixture.offlineDir,
  ];
  return spawnSync('powershell.exe', [...args, ...extraArgs], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    env: cleanEnvironment({
      TEMP: fixture.tempRoot,
      TMP: fixture.tempRoot,
      CLOWDER_TEST_RECEIPT: receiptPath,
      ...envOverrides,
    }),
  });
}

function worktreeList(repo) {
  return git(repo, 'worktree', 'list', '--porcelain');
}

function assertOriginalUntouched(fixture) {
  assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), fixture.baseSha);
  assert.equal(readFileSync(join(fixture.repo, 'local-dirty.txt'), 'utf8'), 'untracked local dirt\n');
  assert.equal(readFileSync(join(fixture.repo, 'tracked-local.txt'), 'utf8'), 'dirty\n');
  const list = worktreeList(fixture.repo);
  assert.equal(list.match(/^worktree /gm)?.length, 1, list);
  const worktreeRoot = join(fixture.tempRoot, 'clowder-release-worktrees');
  if (existsSync(worktreeRoot)) {
    assert.deepEqual(
      readdirSync(worktreeRoot).filter((name) => name.startsWith('clowder-release-')),
      [],
    );
  }
}

test('build-release isolates dirty worktree, freezes Ref, cherry-picks and cleans up', { skip: !windows }, (t) => {
  const fixture = createFixture(t);
  const receiptPath = join(fixture.base, 'receipt.json');
  const result = invokeRelease(fixture, receiptPath, [
    '-Ref',
    fixture.baseSha,
    '-CherryPick',
    fixture.adaptSha,
    '-FeedbackVariant',
    'intern',
    '-SkipPortableZip',
    '-OutDir',
    fixture.outDir,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const summary = JSON.parse(readFileSync(join(fixture.outDir, 'release-summary.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(fixture.outDir, 'build-manifest.json'), 'utf8'));
  const installer = join(fixture.outDir, 'ClowderAI-Setup-1.2.3.exe');
  assert.equal(existsSync(installer), true);
  assert.equal(summary.preflightOnly, false);
  assert.equal(summary.upstreamBase, fixture.baseSha);
  assert.deepEqual(summary.cherryPickedCommits, [fixture.adaptSha]);
  assert.match(summary.finalSourceSha, /^[0-9a-f]{40}$/);
  assert.notEqual(summary.finalSourceSha, fixture.baseSha);
  assert.notEqual(summary.finalSourceSha, fixture.adaptSha);
  assert.equal(summary.feedbackVariant, 'intern');
  assert.equal(summary.skipPortableZip, true);
  assert.equal(summary.diagnosticOnly, false);
  assert.equal(summary.artifacts.portableZip, null);
  assert.equal(manifest.portableZip, null);
  assert.equal(manifest.feedbackVariant, 'intern');
  assert.equal(manifest.diagnosticOnly, false);
  assert.equal(manifest.sourceSha, summary.finalSourceSha);
  assert.equal(summary.manifest.sourceSha, summary.finalSourceSha);
  assert.equal(summary.artifacts.installer.sha256, sha256(installer));
  assert.equal(summary.artifacts.installer.sha256, manifest.installer.sha256);
  assert.equal(summary.verification.feedbackDeployment, 'PASS');
  assert.equal(summary.verification.headStable, 'PASS');
  assert.equal(summary.worktreeRetained, false);
  assert.equal(summary.upstreamBase, summary.originalHeadBefore);
  assert.equal(summary.originalHeadAfter, fixture.baseSha);
  assert.equal(receipt.WorkingDirectory.startsWith(join(fixture.tempRoot, 'clowder-release-worktrees')), true);
  assert.notEqual(resolve(receipt.WorkingDirectory), resolve(fixture.repo));
  assert.equal(receipt.Head, summary.finalSourceSha);
  assert.equal(receipt.IsDetached, true);
  assert.equal(receipt.DirtyFileExists, false);
  assert.equal(receipt.TrackedFileIsBase, true);
  assert.equal(receipt.AdaptedFileExists, true);
  assert.equal(receipt.AdaptedContent, 'adapted local change');
  assert.equal(receipt.FeedbackVariant, 'intern');
  assert.equal(receipt.SkipPortableZip, true);
  assert.equal(receipt.SkipInstaller, false, 'SkipInstaller must not be forwarded unless requested');
  assert.equal(receipt.PreflightOnly, false);
  assert.equal(receipt.PSEdition, 'Desktop');
  assert.match(receipt.PSVersion, /^5\.1\./);
  const log = readFileSync(join(fixture.outDir, 'logs', 'build.log'), 'utf8');
  assert.match(log, /fixture build complete/);
  assert.match(log, /fixture bundled feedback PASS variant=intern/);
  assertOriginalUntouched(fixture);
});

test(
  'build-release PreflightOnly keeps artifacts absent and report records base and cherry-pick',
  { skip: !windows },
  (t) => {
    const fixture = createFixture(t);
    const receiptPath = join(fixture.base, 'preflight-receipt.json');
    const result = invokeRelease(fixture, receiptPath, [
      '-Ref',
      fixture.baseSha,
      '-CherryPick',
      fixture.adaptSha,
      '-FeedbackVariant',
      'intern',
      '-SkipPortableZip',
      '-PreflightOnly',
      '-OutDir',
      fixture.preflightOutDir,
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    const summary = JSON.parse(readFileSync(join(fixture.preflightOutDir, 'preflight-summary.json'), 'utf8'));
    assert.equal(receipt.PreflightOnly, true);
    assert.equal(summary.preflightOnly, true);
    assert.equal(summary.preflightPassed, true);
    assert.equal(summary.upstreamBase, fixture.baseSha);
    assert.deepEqual(summary.cherryPickedCommits, [fixture.adaptSha]);
    assert.equal(existsSync(join(fixture.preflightOutDir, 'build-manifest.json')), false);
    assert.equal(existsSync(join(fixture.preflightOutDir, 'ClowderAI-Setup-1.2.3.exe')), false);
    assert.equal(existsSync(join(fixture.preflightOutDir, 'release-summary.json')), false);
    assert.equal(existsSync(join(fixture.preflightOutDir, 'logs', 'preflight.log')), true);
    assert.match(
      readFileSync(join(fixture.preflightOutDir, 'logs', 'preflight.log'), 'utf8'),
      /fixture preflight PASS/,
    );
    assertOriginalUntouched(fixture);
  },
);

test('build-release verifies and archives a portable zip when it is requested', { skip: !windows }, (t) => {
  const fixture = createFixture(t);
  const receiptPath = join(fixture.base, 'portable-receipt.json');
  const result = invokeRelease(fixture, receiptPath, [
    '-Ref',
    'HEAD',
    '-FeedbackVariant',
    'public',
    '-OutDir',
    fixture.outDir,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const summary = JSON.parse(readFileSync(join(fixture.outDir, 'release-summary.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(fixture.outDir, 'build-manifest.json'), 'utf8'));
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(summary.upstreamBase, fixture.baseSha);
  assert.deepEqual(summary.cherryPickedCommits, []);
  assert.equal(summary.skipPortableZip, false);
  assert.notEqual(summary.artifacts.portableZip, null);
  assert.notEqual(manifest.portableZip, null);
  assert.equal(summary.artifacts.portableZip.sha256, sha256(join(fixture.outDir, 'ClowderAI-1.2.3.zip')));
  assert.equal(summary.artifacts.portableZip.sha256, manifest.portableZip.sha256);
  assert.equal(receipt.SkipPortableZip, false);
  assertOriginalUntouched(fixture);
});

test(
  'build-release rejects HEAD drift after build and still removes the temporary worktree',
  { skip: !windows },
  (t) => {
    const fixture = createFixture(t);
    const receiptPath = join(fixture.base, 'drift-receipt.json');
    const result = invokeRelease(
      fixture,
      receiptPath,
      ['-Ref', fixture.baseSha, '-SkipPortableZip', '-OutDir', fixture.outDir],
      { CLOWDER_TEST_DRIFT: '1' },
    );
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /HEAD drifted during the build/);
    assert.equal(existsSync(join(fixture.outDir, 'release-summary.json')), false);
    assertOriginalUntouched(fixture);
  },
);

test('build-release KeepWorktree retains the detached worktree for inspection', { skip: !windows }, (t) => {
  const fixture = createFixture(t);
  const receiptPath = join(fixture.base, 'keep-receipt.json');
  const result = invokeRelease(fixture, receiptPath, [
    '-Ref',
    fixture.baseSha,
    '-PreflightOnly',
    '-KeepWorktree',
    '-OutDir',
    fixture.preflightOutDir,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const match = result.stdout.match(/Kept isolated worktree: ([^\r\n]+)/);
  assert.ok(match, result.stdout + result.stderr);
  const keptPath = match[1].trim();
  assert.equal(existsSync(keptPath), true);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(resolve(receipt.WorkingDirectory), resolve(keptPath));
  const summary = JSON.parse(readFileSync(join(fixture.preflightOutDir, 'preflight-summary.json'), 'utf8'));
  assert.equal(summary.worktreeRetained, true);
  assert.equal(worktreeList(fixture.repo).match(/^worktree /gm)?.length, 2);
  const cleanup = spawnSync('git', ['-C', fixture.repo, 'worktree', 'remove', '--force', keptPath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cleanup.status, 0, cleanup.stdout + cleanup.stderr);
  assertOriginalUntouched(fixture);
});

test('build-release -SkipInstaller produces a portable-only release with installer scripts and SHA256SUMS.txt', { skip: !windows }, (t) => {
  const fixture = createFixture(t);
  const receiptPath = join(fixture.base, 'portable-only-receipt.json');
  const result = invokeRelease(fixture, receiptPath, [
    '-Ref',
    fixture.baseSha,
    '-SkipInstaller',
    '-OutDir',
    fixture.outDir,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const summary = JSON.parse(readFileSync(join(fixture.outDir, 'release-summary.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(fixture.outDir, 'build-manifest.json'), 'utf8'));
  const zipPath = join(fixture.outDir, 'ClowderAI-1.2.3.zip');
  const installerPath = join(fixture.outDir, 'install-clowder.ps1');
  const launcherPath = join(fixture.outDir, 'install-clowder.bat');
  const manifestPath = join(fixture.outDir, 'build-manifest.json');
  const sumsPath = join(fixture.outDir, 'SHA256SUMS.txt');

  assert.equal(receipt.SkipInstaller, true, 'build-release must forward -SkipInstaller to build-desktop.ps1');
  assert.equal(receipt.SkipPortableZip, false);
  assert.equal(manifest.installer, null);
  assert.notEqual(manifest.portableZip, null);
  assert.equal(summary.skipInstaller, true);
  assert.equal(summary.skipPortableZip, false);
  assert.equal(summary.artifacts.installer, null);
  assert.notEqual(summary.artifacts.portableZip, null);
  assert.equal(summary.artifacts.portableZip.sha256, sha256(zipPath));
  assert.equal(summary.artifacts.portableInstaller.file, 'install-clowder.ps1');
  assert.equal(summary.artifacts.portableInstaller.sha256, sha256(installerPath));
  assert.equal(summary.artifacts.portableLauncher.file, 'install-clowder.bat');
  assert.equal(summary.artifacts.portableLauncher.sha256, sha256(launcherPath));
  assert.equal(summary.verification.sha256Sums, 'PASS');
  assert.equal(existsSync(join(fixture.outDir, 'ClowderAI-Setup-1.2.3.exe')), false);
  for (const file of [zipPath, installerPath, launcherPath, manifestPath, sumsPath, join(fixture.outDir, 'release-summary.json')]) {
    assert.equal(existsSync(file), true, `missing portable release file: ${file}`);
  }

  const sumsRaw = readFileSync(sumsPath);
  assert.equal(sumsRaw[0] === 0xef && sumsRaw[1] === 0xbb && sumsRaw[2] === 0xbf, false, 'SHA256SUMS.txt must be UTF-8 without BOM');
  const sumsText = sumsRaw.toString('utf8');
  assert.equal(sumsText.includes('\r'), false, 'SHA256SUMS.txt must use LF line endings');
  const lines = sumsText.trim().split('\n');
  assert.equal(lines.length, 4);
  const entries = new Map();
  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(match, `non-standard SHA256SUMS line: ${line}`);
    entries.set(match[2], match[1]);
  }
  assert.deepEqual(
    [...entries.keys()].sort(),
    ['ClowderAI-1.2.3.zip', 'build-manifest.json', 'install-clowder.bat', 'install-clowder.ps1'].sort(),
  );
  for (const [name, expected] of entries) {
    assert.equal(sha256(join(fixture.outDir, name)), expected, `SHA256SUMS mismatch for ${name}`);
  }
  assert.equal(summary.checksumManifest.file, 'SHA256SUMS.txt');
  assert.equal(summary.checksumManifest.sha256, sha256(sumsPath));
  assert.equal(summary.checksumManifest.entries, 4);
  const log = readFileSync(join(fixture.outDir, 'logs', 'build.log'), 'utf8');
  assert.match(log, /Skip installer: True/);
  assert.match(log, /SHA256SUMS\.txt verification after archive: PASS/);
  assertOriginalUntouched(fixture);
});

test('build-release rejects -SkipInstaller together with -SkipPortableZip before touching the repository or output', { skip: !windows }, (t) => {
  const fixture = createFixture(t);
  const receiptPath = join(fixture.base, 'never-created-receipt.json');
  const result = invokeRelease(fixture, receiptPath, [
    '-Ref',
    fixture.baseSha,
    '-SkipInstaller',
    '-SkipPortableZip',
    '-OutDir',
    fixture.outDir,
  ]);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /-SkipInstaller and -SkipPortableZip cannot be used together/);
  assert.equal(existsSync(fixture.outDir), false, 'fail-closed check must run before creating OutDir');
  assert.equal(existsSync(receiptPath), false, 'build-desktop.ps1 must not be invoked');
  assertOriginalUntouched(fixture);
});
