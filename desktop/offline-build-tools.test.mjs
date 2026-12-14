import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./scripts/offline-cache.ps1', import.meta.url));
const windows = process.platform === 'win32';

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clowder-offline-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnvironment(overrides) {
  const ignored = new Set([
    'psmodulepath',
    'clowder_offline_cache',
    'clowder_middleware_cache',
    'electron_config_cache',
    'electron_builder_cache',
    'node_options',
    'node_extra_ca_certs',
  ]);
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!ignored.has(name.toLowerCase())) env[name] = value;
  }
  return { ...env, ...overrides };
}

function runPowerShell(script, args, env) {
  return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 120000,
  });
}

function writeCmd(path, lines) {
  writeFileSync(path, `@echo off\r\n${lines.join('\r\n')}\r\n`, 'ascii');
}

function createPnpmFixture(root) {
  const project = join(root, 'project');
  const offline = join(root, 'offline');
  const stage = join(root, 'pnpm-stage');
  mkdirSync(join(project, 'desktop'), { recursive: true });
  mkdirSync(join(stage, 'package', 'bin'), { recursive: true });
  mkdirSync(offline, { recursive: true });
  writeFileSync(join(project, 'package.json'), '{"packageManager":"pnpm@9.15.4"}\n');
  writeFileSync(
    join(project, 'desktop', 'package.json'),
    '{"name":"fixture","version":"1.0.0","devDependencies":{"electron":"35.7.5"}}\n',
  );
  writeFileSync(
    join(stage, 'package', 'package.json'),
    '{"name":"pnpm","version":"9.15.4","bin":{"pnpm":"bin/pnpm.cjs"}}\n',
  );
  writeFileSync(
    join(stage, 'package', 'bin', 'pnpm.cjs'),
    'const args = process.argv.slice(2);\n' +
      "if (args.includes('--version')) { console.log('9.15.4'); process.exit(0); }\n" +
      "console.log('local pnpm fixture', args.join(' '));\n",
  );
  const tgz = join(offline, 'pnpm-9.15.4.tgz');
  const tar = spawnSync('tar.exe', ['-czf', tgz, '-C', stage, 'package'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(tar.status, 0, tar.stdout + tar.stderr);
  const checksumsPath = join(offline, 'checksums.json');
  writeFileSync(
    checksumsPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        pnpm: {
          file: 'pnpm-9.15.4.tgz',
          version: '9.15.4',
          sizeBytes: readFileSync(tgz).length,
          sha256: sha256(tgz),
        },
      },
      null,
      2,
    )}\n`,
  );
  return { project, offline, tgz, checksumsPath };
}

test('a mismatched global pnpm 12 bootstraps locked pnpm locally without global writes', { skip: !windows }, (t) => {
  const root = tempDir(t);
  const { project, offline, tgz } = createPnpmFixture(root);
  const fakeBin = join(root, 'fakebin');
  const localAppData = join(root, 'localappdata');
  mkdirSync(fakeBin);
  mkdirSync(localAppData);
  const globalLog = join(root, 'global-pnpm.log');
  const corepackMarker = join(root, 'corepack-called.txt');
  const globalPnpm = join(fakeBin, 'pnpm.cmd');
  writeCmd(globalPnpm, [
    'echo %*>>"%FAKE_GLOBAL_LOG%"',
    'if "%1"=="--version" goto version',
    'exit /b 42',
    ':version',
    'echo 12.0.0',
    'exit /b 0',
  ]);
  writeCmd(join(fakeBin, 'corepack.cmd'), ['echo called>"%FAKE_COREPACK_MARKER%"', 'exit /b 42']);
  const globalPnpmBefore = readFileSync(globalPnpm);
  const probeDir = join(root, 'probe');
  mkdirSync(probeDir);
  const probeScript = join(probeDir, 'probe.ps1');
  const output = join(probeDir, 'result.json');
  writeFileSync(
    probeScript,
    [
      '$ErrorActionPreference = "Stop"',
      `. ${quote(helper)}`,
      `$result = Ensure-ClowderLocalPnpm -ProjectRoot ${quote(project)} -OfflineCacheDir ${quote(offline)}`,
      '$afterVersion = (& pnpm --version 2>$null | Out-String).Trim()',
      '$out = [ordered]@{',
      '  Version = $result.Version',
      '  Bootstrapped = [bool]$result.Bootstrapped',
      '  UsedOfflineArchive = [bool]$result.UsedOfflineArchive',
      '  ToolDirectory = $result.ToolDirectory',
      '  Command = $result.Command',
      '  PathFirst = @($env:PATH -split ";")[0]',
      '  PnpmAfter = $afterVersion',
      '  GlobalLog = if (Test-Path -LiteralPath $env:FAKE_GLOBAL_LOG) { [IO.File]::ReadAllText($env:FAKE_GLOBAL_LOG) } else { "" }',
      '  CorepackMarker = Test-Path -LiteralPath $env:FAKE_COREPACK_MARKER',
      '  LocalAppDataToolDir = Test-Path -LiteralPath (Join-Path (Join-Path $env:LOCALAPPDATA "clowder-build-tools") "pnpm-9.15.4")',
      '}',
      `[IO.File]::WriteAllText(${quote(output)}, ($out | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))`,
    ].join('\n'),
  );
  const env = cleanEnvironment({
    PATH: `${fakeBin};${process.env.PATH}`,
    LOCALAPPDATA: localAppData,
    FAKE_GLOBAL_LOG: globalLog,
    FAKE_COREPACK_MARKER: corepackMarker,
  });

  const first = runPowerShell(probeScript, [], env);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstResult = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(firstResult.Version, '9.15.4');
  assert.equal(firstResult.Bootstrapped, true);
  assert.equal(firstResult.UsedOfflineArchive, true);
  assert.equal(firstResult.PnpmAfter, '9.15.4');
  assert.equal(firstResult.ToolDirectory, join(offline, '_tools', 'pnpm-9.15.4'));
  assert.equal(firstResult.PathFirst, firstResult.ToolDirectory);
  const firstGlobalLog = Array.isArray(firstResult.GlobalLog)
    ? firstResult.GlobalLog.join('\n')
    : firstResult.GlobalLog;
  assert.equal(firstGlobalLog.trim(), '--version');
  assert.equal(firstResult.CorepackMarker, false);
  assert.equal(firstResult.LocalAppDataToolDir, false);
  assert.deepEqual(readFileSync(globalPnpm), globalPnpmBefore, 'the global pnpm shim is untouched');
  assert.equal(existsSync(tgz), true, 'the verified offline tarball remains available');

  const second = runPowerShell(probeScript, [], env);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const secondResult = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(secondResult.Version, '9.15.4');
  assert.equal(secondResult.Bootstrapped, false);
  assert.equal(secondResult.ToolDirectory, firstResult.ToolDirectory);
  const secondGlobalLog = Array.isArray(secondResult.GlobalLog)
    ? secondResult.GlobalLog.join('\n')
    : secondResult.GlobalLog;
  assert.equal(secondGlobalLog.trim().split(/\r?\n/).length, 2);
  assert.equal(readFileSync(globalPnpm).equals(globalPnpmBefore), true);
  assert.equal(process.env.PATH.includes(firstResult.ToolDirectory), false, 'the parent process PATH is unchanged');
});

test('Node 24 system CA injection is additive, idempotent and respects explicit CA flags', { skip: !windows }, (t) => {
  const root = tempDir(t);
  const script = join(root, 'ca.ps1');
  const output = join(root, 'ca.json');
  writeFileSync(
    script,
    [
      '$ErrorActionPreference = "Stop"',
      `. ${quote(helper)}`,
      '$env:NODE_OPTIONS = "--max-old-space-size=4096"',
      '$env:NODE_EXTRA_CA_CERTS = ""',
      '$first = Enable-ClowderNodeSystemCa -NodeVersion "v24.16.0"',
      '$afterFirst = $env:NODE_OPTIONS',
      '$second = Enable-ClowderNodeSystemCa -NodeVersion "v24.16.0"',
      '$afterSecond = $env:NODE_OPTIONS',
      '$env:NODE_OPTIONS = "--use-bundled-ca"',
      '$third = Enable-ClowderNodeSystemCa -NodeVersion "v24.16.0"',
      '$afterThird = $env:NODE_OPTIONS',
      '$env:NODE_OPTIONS = ""',
      '$old = Enable-ClowderNodeSystemCa -NodeVersion "v22.12.0"',
      '$afterOld = [string]$env:NODE_OPTIONS',
      '$out = [ordered]@{ first=$first; afterFirst=$afterFirst; second=$second; afterSecond=$afterSecond; third=$third; afterThird=$afterThird; old=$old; afterOld=$afterOld }',
      `[IO.File]::WriteAllText(${quote(output)}, ($out | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))`,
    ].join('\n'),
  );
  const result = runPowerShell(script, [], cleanEnvironment({}));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const observed = JSON.parse(readFileSync(output, 'utf8'));
  assert.deepEqual(observed, {
    first: true,
    afterFirst: '--max-old-space-size=4096 --use-system-ca',
    second: false,
    afterSecond: '--max-old-space-size=4096 --use-system-ca',
    third: false,
    afterThird: '--use-bundled-ca',
    old: false,
    afterOld: '',
  });
});

test(
  'Initialize-ClowderOfflineEnvironment seeds Electron and builder caches in the writable work root',
  { skip: !windows },
  (t) => {
    const root = tempDir(t);
    const { project, offline, checksumsPath } = createPnpmFixture(root);
    const electronSource = join(root, 'electron-source');
    mkdirSync(electronSource);
    writeFileSync(join(electronSource, 'electron.exe'), 'electron fixture');
    writeFileSync(join(electronSource, 'version'), '35.7.5\n');
    const electronZip = join(offline, 'electron-v35.7.5-win32-x64.zip');
    const zipResult = spawnSync(
      'tar.exe',
      ['-a', '-c', '-f', electronZip, '-C', electronSource, 'electron.exe', 'version'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(zipResult.status, 0, zipResult.stdout + zipResult.stderr);
    const checksums = JSON.parse(readFileSync(checksumsPath, 'utf8'));
    checksums.electron = {
      file: 'electron-v35.7.5-win32-x64.zip',
      version: '35.7.5',
      sizeBytes: readFileSync(electronZip).length,
      sha256: sha256(electronZip),
    };
    writeFileSync(checksumsPath, `${JSON.stringify(checksums, null, 2)}\n`);

    const fakeBin = join(root, 'fakebin');
    mkdirSync(fakeBin);
    writeCmd(join(fakeBin, 'pnpm.cmd'), [
      'if "%1"=="--version" goto version',
      'exit /b 42',
      ':version',
      'echo 12.0.0',
      'exit /b 0',
    ]);
    const probeScript = join(root, 'init.ps1');
    const output = join(root, 'init.json');
    writeFileSync(
      probeScript,
      [
        '$ErrorActionPreference = "Stop"',
        `. ${quote(helper)}`,
        '$env:ELECTRON_BUILDER_CACHE = ""',
        '$env:electron_config_cache = ""',
        `$result = Initialize-ClowderOfflineEnvironment -ProjectRoot ${quote(project)} -OfflineCacheDir ${quote(offline)}`,
        '$out = [ordered]@{',
        '  WorkRoot = $result.WorkRoot',
        '  ElectronCacheRoot = $result.ElectronCacheRoot',
        '  ElectronCachePath = $result.ElectronCachePath',
        '  ElectronCacheExists = Test-Path -LiteralPath $result.ElectronCachePath',
        '  BuilderCache = $result.BuilderCache',
        '  EnvElectronCache = $env:electron_config_cache',
        '  EnvBuilderCache = $env:ELECTRON_BUILDER_CACHE',
        '  NodeOptions = $env:NODE_OPTIONS',
        '  CaInjected = [bool]$result.CaInjected',
        '  PnpmVersion = $result.Pnpm.Version',
        '}',
        `[IO.File]::WriteAllText(${quote(output)}, ($out | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))`,
      ].join('\n'),
    );
    const env = cleanEnvironment({
      PATH: `${fakeBin};${process.env.PATH}`,
      LOCALAPPDATA: join(root, 'localappdata'),
    });
    const result = runPowerShell(probeScript, [], env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const observed = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(observed.WorkRoot, join(offline, '_work'));
    assert.equal(observed.ElectronCacheRoot, join(offline, '_work', 'electron-cache'));
    assert.equal(observed.ElectronCacheExists, true);
    assert.equal(
      observed.ElectronCachePath,
      join(
        offline,
        '_work',
        'electron-cache',
        'f71d58b9535ad2f1d90f09dd91a30fea648c4fe7e710e38a47d6983edd09e53f',
        'electron-v35.7.5-win32-x64.zip',
      ),
    );
    assert.equal(observed.BuilderCache, join(offline, '_work', 'electron-builder'));
    assert.equal(observed.EnvElectronCache, observed.ElectronCacheRoot);
    assert.equal(observed.EnvBuilderCache, observed.BuilderCache);
    assert.equal(observed.PnpmVersion, '9.15.4');
    assert.equal(
      Number(process.versions.node.split('.')[0]) < 24 || observed.NodeOptions.includes('--use-system-ca'),
      true,
    );
    assert.equal(observed.CaInjected, Number(process.versions.node.split('.')[0]) >= 24);
  },
);
