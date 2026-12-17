import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const worktreeRoot = fileURLToPath(new URL('..', import.meta.url));
const scriptsDir = join(worktreeRoot, 'desktop', 'scripts');
const installerPs1 = join(scriptsDir, 'install-clowder.ps1');
const installerBat = join(scriptsDir, 'install-clowder.bat');
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const tarExe = join(systemRoot, 'System32', 'tar.exe');
const realNodeExe = process.execPath;
const fixtureSha = 'c'.repeat(40);

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function ensureDir(directory) {
  mkdirSync(directory, { recursive: true });
}

function writeText(file, text) {
  ensureDir(dirname(file));
  writeFileSync(file, text, 'utf8');
}

function writeJson(file, value) {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function copyScript(name) {
  return join(scriptsDir, name);
}

function createPayload(root, { version, exeLabel = 'default', extraScripts = true } = {}) {
  ensureDir(root);
  const files = {
    'desktop-dist/Clowder AI.exe': `fixture desktop exe ${version} ${exeLabel}`,
    'desktop-dist/resources/app.asar': `fixture app asar ${version} ${exeLabel}`,
    'node/node.exe': `fixture node placeholder ${version} ${exeLabel}`,
    '.cat-cafe/redis/windows/redis-server.exe': `fixture redis ${version} ${exeLabel}`,
    'packages/api/dist/index.desktop.js': `// fixture api ${version} ${exeLabel}\n`,
    'packages/api/dist/.build-commit': `${fixtureSha}\n`,
    'packages/api/node_modules/sample/index.js': `module.exports = ${JSON.stringify(version)};\n`,
    'packages/web/index.html': `fixture web ${version}\n`,
    'packages/web/.next/.build-commit': `${fixtureSha}\n`,
    'package.json': `${JSON.stringify({ name: 'clowder-ai', private: true, version }, null, 2)}\n`,
    'desktop/package.json': `${JSON.stringify({ name: 'clowder-ai-desktop', private: true, version }, null, 2)}\n`,
    'desktop/assets/icon.ico': Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]),
    'cat-cafe-skills/refs/sample.md': `# fixture skills ${version}\n`,
    '.env.example':
      'FRONTEND_PORT=3003\nAPI_SERVER_PORT=3004\nNEXT_PUBLIC_API_URL=http://localhost:3004\nREDIS_PORT=6399\n',
  };
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, relative);
    ensureDir(dirname(target));
    writeFileSync(target, content);
  }
  if (extraScripts) {
    ensureDir(join(root, 'scripts'));
    for (const name of [
      'post-install-offline.ps1',
      'generate-desktop-config.ps1',
      'stop-installed-desktop.ps1',
      'resolve-install-path.ps1',
      'install-clowder.ps1',
      'install-clowder.bat',
    ]) {
      copyFileSync(copyScript(name), join(root, 'scripts', name));
    }
    writeText(
      join(root, 'scripts', 'sync-agent-hooks-offline.mjs'),
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const args = process.argv.slice(2);',
        "const projectRoot = args[args.indexOf('--project-root') + 1];",
        "fs.writeFileSync(path.join(projectRoot, '.agent-hooks-invoked.json'), JSON.stringify(args));",
      ].join('\n'),
    );
  }
  return root;
}

function createPortableZip(base, { filename, version, exeLabel = 'default', extraScripts = true } = {}) {
  const safeName = filename || `ClowderAI-${version}.zip`;
  const staging = join(base, `staging-${version}-${Math.random().toString(16).slice(2)}`);
  createPayload(staging, { version, exeLabel, extraScripts });
  const zipPath = join(base, safeName);
  const packed = spawnSync(tarExe, ['-a', '-c', '-f', zipPath, '-C', staging, '.'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(packed.error, undefined, packed.error?.message);
  assert.equal(packed.status, 0, packed.stdout + packed.stderr);
  rmSync(staging, { recursive: true, force: true });
  return { zipPath, sha256: sha256(zipPath), version, filename: safeName };
}

function writeSums(file, artifacts) {
  const lines = artifacts
    .map(
      (artifact) =>
        `${artifact.sha256 || sha256(artifact.zipPath)}  ${artifact.filename || artifact.zipPath.split(/[\\/]/).pop()}`,
    )
    .join('\n');
  writeText(file, `${lines}\n`);
}

function isolatedEnv(base, overrides = {}) {
  const env = { ...process.env };
  delete env.PSModulePath;
  delete env.CLOWDER_TEST_LONG_PATHS_ENABLED;
  delete env.CLOWDER_TEST_RECEIPT;
  delete env.CLOWDER_TEST_DRIFT;
  env.LOCALAPPDATA = join(base, 'localappdata');
  env.APPDATA = join(base, 'appdata');
  env.USERPROFILE = join(base, 'home');
  env.HOME = join(base, 'home');
  ensureDir(env.LOCALAPPDATA);
  ensureDir(env.APPDATA);
  ensureDir(env.USERPROFILE);
  return { ...env, ...overrides };
}

function createIsolatedContext(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'clowder-portable-install-')));
  t.after(async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        rmSync(base, { recursive: true, force: true });
        return;
      } catch (error) {
        if (attempt === 7) throw error;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      }
    }
  });
  const paths = {
    base,
    destination: join(base, 'install', 'ClowderAI'),
    shortcutDir: join(base, 'desktop-shortcuts'),
    startMenuDir: join(base, 'start-menu'),
    profileRoot: join(base, 'profile'),
    localAppData: join(base, 'localappdata'),
  };
  for (const directory of [paths.shortcutDir, paths.startMenuDir, paths.profileRoot, paths.localAppData]) {
    ensureDir(directory);
  }
  return paths;
}

function invokeInstaller(
  context,
  {
    zipPath,
    checksumPath,
    extraArgs = [],
    envOverrides = {},
    ps1 = installerPs1,
    destination = context.destination,
    mode = 'slot',
    resultPath = join(context.base, `result-${Math.random().toString(16).slice(2)}.json`),
    skipHooks = true,
    noLaunch = true,
    skipSystemDiscovery = false,
  } = {},
) {
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    ps1,
    '-Destination',
    destination,
    '-Mode',
    mode,
    '-ShortcutDir',
    context.shortcutDir,
    '-StartMenuDir',
    context.startMenuDir,
    '-UserProfileRoot',
    context.profileRoot,
    '-ResultPath',
    resultPath,
  ];
  if (zipPath) args.push('-ZipPath', zipPath);
  if (checksumPath) args.push('-ChecksumPath', checksumPath);
  if (noLaunch) args.push('-NoLaunch');
  if (skipHooks) args.push('-SkipHooks');
  if (skipSystemDiscovery) args.push('-SkipSystemDiscovery');
  args.push(...extraArgs);
  const result = spawnSync('powershell.exe', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    cwd: context.base,
    env: isolatedEnv(context.base, envOverrides),
  });
  let receipt = null;
  if (existsSync(resultPath)) {
    receipt = JSON.parse(readFileSync(resultPath, 'utf8'));
  }
  let stdoutReceipt = null;
  try {
    stdoutReceipt = JSON.parse(result.stdout.trim());
  } catch {
    // Kept null so assertion messages can show raw output.
  }
  return { ...result, resultPath, receipt, stdoutReceipt };
}

function readShortcut(lnkPath) {
  const command = [
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK_PATH);',
    '[pscustomobject]@{TargetPath=$s.TargetPath;WorkingDirectory=$s.WorkingDirectory;IconLocation=$s.IconLocation} | ConvertTo-Json -Compress',
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LNK_PATH: lnkPath },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout.trim());
}

function writeShortcut(lnkPath, targetPath, workingDirectory) {
  ensureDir(dirname(lnkPath));
  const command = [
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK_PATH);',
    '$s.TargetPath=$env:LNK_TARGET;',
    '$s.WorkingDirectory=$env:LNK_WORKDIR;',
    '$s.Save()',
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LNK_PATH: lnkPath, LNK_TARGET: targetPath, LNK_WORKDIR: workingDirectory },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function readJunction(linkPath) {
  const command = [
    '$i=Get-Item -LiteralPath $env:LINK_PATH -Force -ErrorAction Stop;',
    '[pscustomobject]@{Attributes=[int]$i.Attributes;LinkType=[string]$i.LinkType;Target=[string](@($i.Target)[0]);IsContainer=[bool]$i.PSIsContainer} | ConvertTo-Json -Compress',
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LINK_PATH: linkPath },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout.trim());
}

function normalizedPath(value) {
  return resolve(value)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}

function listStagingEntries(destination) {
  if (!existsSync(destination)) return [];
  return readdirSync(destination).filter((name) => name.startsWith('.install-') || name.startsWith('.prev-'));
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeStoredZip(zipPath, entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data, externalAttributes = 0, versionMadeBy = 20 } of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const content = Buffer.from(data);
    const crc = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuffer, content);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(versionMadeBy, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(0, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(content.length, 20);
    entry.writeUInt32LE(content.length, 24);
    entry.writeUInt16LE(nameBuffer.length, 28);
    entry.writeUInt16LE(0, 30);
    entry.writeUInt16LE(0, 32);
    entry.writeUInt16LE(0, 34);
    entry.writeUInt16LE(0, 36);
    entry.writeUInt32LE(externalAttributes >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuffer);
    offset += local.length + nameBuffer.length + content.length;
  }
  const centralBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  writeFileSync(zipPath, Buffer.concat([...chunks, centralBuffer, eocd]));
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForAlive(pid, expected = true, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isAlive(pid) === expected) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  return false;
}

function spawnDummyNode(exePath, scriptPath, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(exePath, [scriptPath], {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('spawn', () => {
      child.unref();
      resolvePromise(child.pid);
    });
    child.once('error', rejectPromise);
  });
}

function killPid(pid) {
  if (!pid) return;
  spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
}

function assertNoStaging(destination) {
  assert.deepEqual(listStagingEntries(destination), [], `unexpected staging/previous directories in ${destination}`);
}

test(
  'scenario 1: verified portable ZIP installs a full slot, initializes it, writes receipts and shortcuts',
  { skip: !windows, timeout: 180000 },
  (t) => {
    const context = createIsolatedContext(t);
    const artifact = createPortableZip(context.base, { version: '1.2.3', exeLabel: 'slot-main' });
    const sumsPath = join(context.base, 'SHA256SUMS.txt');
    writeSums(sumsPath, [artifact]);

    const precious = join(context.localAppData, 'Clowder AI', 'data', 'precious.txt');
    writeText(precious, 'real user data sentinel must stay untouched\n');
    const preciousBefore = sha256(precious);

    const run = invokeInstaller(context, { zipPath: artifact.zipPath, checksumPath: sumsPath });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.ok(run.receipt, `missing receipt file; stdout=${run.stdout}`);
    assert.deepEqual(run.stdoutReceipt, run.receipt, 'stdout JSON and -ResultPath JSON must agree');

    const target = join(context.destination, 'v1.2.3');
    const receipt = run.receipt;
    assert.equal(receipt.schemaVersion, 1);
    assert.equal(receipt.success, true);
    assert.equal(receipt.status, 'installed');
    assert.equal(receipt.reused, false);
    assert.equal(receipt.mode, 'slot');
    assert.equal(receipt.version, '1.2.3');
    assert.equal(receipt.destination, context.destination);
    assert.equal(receipt.directory, target);
    assert.equal(receipt.zipName, 'ClowderAI-1.2.3.zip');
    assert.equal(receipt.archiveSha256, artifact.sha256);
    assert.equal(receipt.checksumVerified, true);
    assert.equal(receipt.checksumSource, 'SHA256SUMS.txt');
    assert.equal(receipt.sourceSha, fixtureSha);
    assert.match(receipt.executableSha256, /^[0-9a-f]{64}$/);
    assert.equal(receipt.executableSha256, sha256(join(target, 'desktop-dist', 'Clowder AI.exe')));
    assert.equal(receipt.launched, false);
    assert.equal(receipt.launchPid, null);
    assert.deepEqual(receipt.legacyInstallationsDetected, []);
    assert.match(receipt.installedAt, /^\d{4}-\d{2}-\d{2}T/);

    // Extraction layout and portable core payload.
    for (const relative of [
      'desktop-dist/Clowder AI.exe',
      'desktop-dist/resources/app.asar',
      'node/node.exe',
      '.cat-cafe/redis/windows/redis-server.exe',
      'packages/api/dist/index.desktop.js',
      'packages/web/index.html',
      'package.json',
    ]) {
      assert.equal(existsSync(join(target, relative)), true, `missing extracted payload: ${relative}`);
    }
    assert.equal(
      readFileSync(join(target, 'desktop-dist/Clowder AI.exe'), 'utf8'),
      'fixture desktop exe 1.2.3 slot-main',
    );

    // Portable post-install scripts and desktop config actually ran.
    assert.equal(existsSync(join(target, '.env')), true, 'post-install-offline.ps1 should generate .env');
    assert.match(readFileSync(join(target, '.env'), 'utf8'), /FRONTEND_PORT=3003/);
    const desktopConfig = JSON.parse(readFileSync(join(target, '.cat-cafe', 'desktop-config.json'), 'utf8'));
    assert.equal(desktopConfig.installType, 'portable');
    assert.equal(desktopConfig.version, '1.2.3');
    assert.equal(
      existsSync(join(target, '.installer-logs', 'agent-hooks.log')),
      false,
      '-SkipHooks must not run the hook phase',
    );
    const linkedSkills = readJunction(join(context.profileRoot, '.claude', 'skills'));
    assert.equal(linkedSkills.IsContainer, true);
    assert.equal((linkedSkills.Attributes & 0x400) !== 0, true);
    assert.equal(normalizedPath(linkedSkills.Target), normalizedPath(join(target, 'cat-cafe-skills')));

    // scripts\node_modules is an admin-free NTFS junction to packages\api\node_modules.
    const junction = readJunction(join(target, 'scripts', 'node_modules'));
    assert.equal(junction.IsContainer, true);
    assert.equal((junction.Attributes & 0x400) !== 0, true);
    assert.equal(
      ['Junction', 'SymbolicLink'].includes(junction.LinkType),
      true,
      `unexpected link type ${junction.LinkType}`,
    );
    assert.equal(normalizedPath(junction.Target), normalizedPath(join(target, 'packages', 'api', 'node_modules')));

    // installation.json and current-installation.json.
    const installation = JSON.parse(readFileSync(join(target, 'installation.json'), 'utf8'));
    assert.equal(installation.schemaVersion, 1);
    assert.equal(installation.version, '1.2.3');
    assert.equal(installation.zipName, 'ClowderAI-1.2.3.zip');
    assert.equal(installation.archiveSha256, artifact.sha256);
    assert.equal(installation.sourceSha, fixtureSha);
    assert.equal(installation.executableSha256, receipt.executableSha256);
    assert.equal(installation.mode, 'slot');
    assert.equal(installation.installedAt, receipt.installedAt);
    const current = JSON.parse(readFileSync(join(context.destination, 'current-installation.json'), 'utf8'));
    assert.equal(current.directory, target);
    assert.equal(current.version, '1.2.3');
    assert.equal(current.archiveSha256, artifact.sha256);
    assert.equal(current.mode, 'slot');
    assert.equal(current.installedAt, receipt.installedAt);
    assert.equal(receipt.currentInstallationPath, join(context.destination, 'current-installation.json'));

    // Desktop and Start Menu shortcuts point directly at the Electron executable.
    const exePath = join(target, 'desktop-dist', 'Clowder AI.exe');
    const iconPath = join(target, 'desktop', 'assets', 'icon.ico');
    const desktopLnk = join(context.shortcutDir, 'Clowder AI.lnk');
    const startMenuLnk = join(context.startMenuDir, 'Clowder AI', 'Clowder AI.lnk');
    assert.equal(receipt.desktopShortcut, desktopLnk);
    assert.equal(receipt.startMenuShortcut, startMenuLnk);
    for (const lnk of [desktopLnk, startMenuLnk]) {
      assert.equal(existsSync(lnk), true, `missing shortcut ${lnk}`);
      const shortcut = readShortcut(lnk);
      assert.equal(normalizedPath(shortcut.TargetPath), normalizedPath(exePath));
      assert.equal(normalizedPath(shortcut.WorkingDirectory), normalizedPath(target));
      assert.equal(normalizedPath(shortcut.IconLocation.split(',')[0]), normalizedPath(iconPath));
    }

    // User data and staging are untouched/cleaned respectively.
    assert.equal(sha256(precious), preciousBefore);
    assertNoStaging(context.destination);
    assert.equal(existsSync(join(context.destination, '.install-stale')), false);
  },
);

test('scenario 2: a tampered ZIP fails checksum verification before any target write', { skip: !windows }, (t) => {
  const context = createIsolatedContext(t);
  const artifact = createPortableZip(context.base, { version: '1.2.3', exeLabel: 'tamper' });
  const sumsPath = join(context.base, 'SHA256SUMS.txt');
  writeSums(sumsPath, [artifact]);
  const bytes = readFileSync(artifact.zipPath);
  bytes[Math.max(0, bytes.length - 12)] ^= 0xff;
  writeFileSync(artifact.zipPath, bytes);

  const run = invokeInstaller(context, { zipPath: artifact.zipPath, checksumPath: sumsPath });
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.ok(run.receipt);
  assert.equal(run.receipt.success, false);
  assert.equal(run.receipt.status, 'failed');
  assert.equal(run.receipt.reused, false);
  assert.equal(run.receipt.checksumVerified, false);
  assert.match(run.receipt.error, /SHA-256 checksum mismatch|checksum mismatch/i);
  assert.equal(existsSync(context.destination), false, 'tampered ZIP must not create the destination');
  assert.equal(existsSync(context.shortcutDir + '/Clowder AI.lnk'), false);
  assert.deepEqual(run.stdoutReceipt, run.receipt);
});

test('scenario 3: a traversal ZIP entry is rejected before extraction and target write', { skip: !windows }, (t) => {
  const context = createIsolatedContext(t);
  const zipPath = join(context.base, 'ClowderAI-9.9.9.zip');
  writeStoredZip(zipPath, [
    { name: '../escape.txt', data: 'escape attempt' },
    { name: './desktop/package.json', data: JSON.stringify({ version: '9.9.9' }) },
  ]);
  const sumsPath = join(context.base, 'SHA256SUMS.txt');
  writeSums(sumsPath, [{ zipPath, filename: 'ClowderAI-9.9.9.zip' }]);

  const run = invokeInstaller(context, { zipPath, checksumPath: sumsPath });
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.ok(run.receipt);
  assert.equal(run.receipt.success, false);
  assert.equal(run.receipt.errors, undefined);
  assert.match(run.receipt.error, /path traversal|\.\.|Unsafe ZIP entry/i);
  assert.equal(existsSync(context.destination), false, 'unsafe ZIP must not create the destination');
  assert.equal(existsSync(join(context.base, 'escape.txt')), false);
  assert.equal(existsSync(join(context.base, 'install', 'escape.txt')), false);
  assert.equal(existsSync(join(context.shortcutDir, 'Clowder AI.lnk')), false);
});

test(
  'scenario 3b: absolute, colon/drive and symlink ZIP entries are rejected before extraction',
  { skip: !windows },
  (t) => {
    const context = createIsolatedContext(t);
    const cases = [
      { label: 'absolute', entry: { name: '/absolute.txt', data: 'absolute' }, pattern: /absolute path/i },
      { label: 'colon', entry: { name: 'C:/drive-escape.txt', data: 'drive' }, pattern: /colon|drive/i },
      {
        label: 'symlink',
        entry: { name: 'link-to-outside', data: 'target', externalAttributes: 0xa1ff0000, versionMadeBy: 0x0314 },
        pattern: /symlink|reparse/i,
      },
    ];
    for (const [index, item] of cases.entries()) {
      const zipPath = join(context.base, `ClowderAI-9.9.${index}.zip`);
      writeStoredZip(zipPath, [item.entry]);
      const sumsPath = join(context.base, `SHA256SUMS-${index}.txt`);
      writeSums(sumsPath, [{ zipPath, filename: `ClowderAI-9.9.${index}.zip` }]);
      const run = invokeInstaller(context, { zipPath, checksumPath: sumsPath });
      assert.notEqual(run.status, 0, `${item.label}: ${run.stdout}${run.stderr}`);
      assert.ok(run.receipt);
      assert.equal(run.receipt.success, false);
      assert.match(run.receipt.error, item.pattern, `${item.label}: ${run.receipt.error}`);
      assert.equal(existsSync(context.destination), false, `${item.label} ZIP must not create the destination`);
    }
    assert.equal(existsSync(join(context.base, 'absolute.txt')), false);
    assert.equal(existsSync(join(context.base, 'drive-escape.txt')), false);
  },
);

test('scenario 4: installing the same ZIP twice reuses the verified slot idempotently', { skip: !windows }, (t) => {
  const context = createIsolatedContext(t);
  const artifact = createPortableZip(context.base, { version: '1.2.3', exeLabel: 'idempotent' });
  const sumsPath = join(context.base, 'SHA256SUMS.txt');
  writeSums(sumsPath, [artifact]);

  const first = invokeInstaller(context, { zipPath: artifact.zipPath, checksumPath: sumsPath });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.receipt.reused, false);
  const target = join(context.destination, 'v1.2.3');
  const installedAt = first.receipt.installedAt;
  const recordBefore = readFileSync(join(target, 'installation.json'), 'utf8');
  const envBefore = readFileSync(join(target, '.env'), 'utf8');

  const second = invokeInstaller(context, { zipPath: artifact.zipPath, checksumPath: sumsPath });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(second.receipt.success, true);
  assert.equal(second.receipt.reused, true);
  assert.equal(second.receipt.status, 'reused');
  assert.equal(second.receipt.directory, target);
  assert.equal(second.receipt.installedAt, installedAt);
  assert.equal(second.receipt.archiveSha256, artifact.sha256);
  assert.equal(readFileSync(join(target, 'installation.json'), 'utf8'), recordBefore);
  assert.equal(readFileSync(join(target, '.env'), 'utf8'), envBefore);
  assert.equal(readdirSync(context.destination).filter((name) => name.startsWith('v1.2.3')).length, 1);
  assertNoStaging(context.destination);
  const shortcut = readShortcut(join(context.shortcutDir, 'Clowder AI.lnk'));
  assert.equal(normalizedPath(shortcut.TargetPath), normalizedPath(join(target, 'desktop-dist', 'Clowder AI.exe')));
  const current = JSON.parse(readFileSync(join(context.destination, 'current-installation.json'), 'utf8'));
  assert.equal(current.directory, target);
});

test(
  'scenario 4b: reusing a verified slot still stops processes from a deferred old root',
  { skip: !windows, timeout: 180000 },
  async (t) => {
    const context = createIsolatedContext(t);
    const artifact = createPortableZip(context.base, { version: '1.2.3', exeLabel: 'reuse-deferred' });
    const sumsPath = join(context.base, 'SHA256SUMS.txt');
    writeSums(sumsPath, [artifact]);

    const first = invokeInstaller(context, { zipPath: artifact.zipPath, checksumPath: sumsPath });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const target = join(context.destination, 'v1.2.3');

    // A different old root without its own stop script is referenced only by the
    // desktop shortcut. Reusing the verified slot must still stop it via the
    // reused target's stop-installed-desktop.ps1.
    const oldRoot = join(context.base, 'legacy-other-root');
    writeText(join(oldRoot, 'desktop-dist', 'Clowder AI.exe'), 'fixture legacy exe');
    writeText(join(oldRoot, 'package.json'), '{"name":"clowder-ai","version":"0.0.1"}\n');
    ensureDir(join(oldRoot, 'node'));
    copyFileSync(realNodeExe, join(oldRoot, 'node', 'node.exe'));
    writeText(join(oldRoot, 'hold.js'), 'setInterval(() => {}, 1000);\n');
    const oldPid = await spawnDummyNode(join(oldRoot, 'node', 'node.exe'), join(oldRoot, 'hold.js'), oldRoot);
    t.after(() => killPid(oldPid));
    assert.equal(await waitForAlive(oldPid, true), true, 'deferred old root node did not start');
    writeShortcut(
      join(context.shortcutDir, 'Clowder AI.lnk'),
      join(oldRoot, 'desktop-dist', 'Clowder AI.exe'),
      oldRoot,
    );

    try {
      const second = invokeInstaller(context, { zipPath: artifact.zipPath, checksumPath: sumsPath });
      assert.equal(second.status, 0, second.stdout + second.stderr);
      assert.equal(second.receipt.success, true);
      assert.equal(second.receipt.reused, true);
      assert.equal(second.receipt.directory, target);
      assert.equal(
        await waitForAlive(oldPid, false, 3000),
        true,
        `deferred old root node (pid ${oldPid}) should have been stopped`,
      );
      const shortcut = readShortcut(join(context.shortcutDir, 'Clowder AI.lnk'));
      assert.equal(normalizedPath(shortcut.TargetPath), normalizedPath(join(target, 'desktop-dist', 'Clowder AI.exe')));
      assert.equal(existsSync(join(oldRoot, 'hold.js')), true, 'the old root files themselves are not deleted');
      assertNoStaging(context.destination);
    } finally {
      killPid(oldPid);
      await waitForAlive(oldPid, false, 5000);
    }
  },
);

test(
  'scenario 5: upgrading v1 to v2 silently stops only owned old processes and preserves files/user data',
  { skip: !windows, timeout: 180000 },
  async (t) => {
    const context = createIsolatedContext(t);
    const v1 = createPortableZip(context.base, { version: '1.0.0', exeLabel: 'v1' });
    const v2 = createPortableZip(context.base, { version: '2.0.0', exeLabel: 'v2' });
    const sumsPath = join(context.base, 'SHA256SUMS.txt');
    writeSums(sumsPath, [v1, v2]);

    // A user-created real skills directory must never be replaced by a Clowder link.
    const userSkills = join(context.profileRoot, '.codex', 'skills');
    writeText(join(userSkills, 'keep.txt'), 'keep-me\n');

    const first = invokeInstaller(context, { zipPath: v1.zipPath, checksumPath: sumsPath });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const v1Target = join(context.destination, 'v1.0.0');
    const v2Target = join(context.destination, 'v2.0.0');
    assert.equal(first.receipt.directory, v1Target);
    assert.equal(
      normalizedPath(readJunction(join(context.profileRoot, '.claude', 'skills')).Target),
      normalizedPath(join(v1Target, 'cat-cafe-skills')),
    );

    // Replace the placeholder with a real node.exe inside v1 and run a real
    // dummy process from the old slot. Also run an unrelated node outside it.
    // Simulate an older slot whose bundled stop helper only knows the main
    // process: the v2 installer must still stop node/redis orphans itself.
    writeText(
      join(v1Target, 'scripts', 'stop-installed-desktop.ps1'),
      "Write-Output 'STOP|stage|fixture-main-only'\nexit 0\n",
    );
    copyFileSync(realNodeExe, join(v1Target, 'node', 'node.exe'));
    const holdScript = 'setInterval(() => {}, 1000);\n';
    writeText(join(v1Target, 'hold.js'), holdScript);
    const oldPid = await spawnDummyNode(join(v1Target, 'node', 'node.exe'), join(v1Target, 'hold.js'), v1Target);
    // A real redis-server.exe-shaped process under the old slot's Redis tree:
    // main-process discovery alone must not leave this orphan holding the Redis port.
    const oldRedisExe = join(v1Target, '.cat-cafe', 'redis', 'windows', 'redis-server.exe');
    copyFileSync(realNodeExe, oldRedisExe);
    const oldRedisPid = await spawnDummyNode(oldRedisExe, join(v1Target, 'hold.js'), v1Target);
    const unrelatedDir = join(context.base, 'unrelated-node');
    ensureDir(join(unrelatedDir, 'node'));
    copyFileSync(realNodeExe, join(unrelatedDir, 'node', 'node.exe'));
    writeText(join(unrelatedDir, 'hold.js'), holdScript);
    const unrelatedPid = await spawnDummyNode(
      join(unrelatedDir, 'node', 'node.exe'),
      join(unrelatedDir, 'hold.js'),
      unrelatedDir,
    );
    t.after(() => {
      if (oldPid) killPid(oldPid);
      if (oldRedisPid) killPid(oldRedisPid);
      if (unrelatedPid) killPid(unrelatedPid);
    });
    assert.equal(await waitForAlive(oldPid, true), true, 'old dummy node did not start');
    assert.equal(await waitForAlive(oldRedisPid, true), true, 'old dummy redis-server did not start');
    assert.equal(await waitForAlive(unrelatedPid, true), true, 'unrelated dummy node did not start');

    try {
      // Guard against accidental damage to v1 payload files and user data.
      const v1KeepFiles = [
        'package.json',
        'desktop-dist/resources/app.asar',
        'desktop-dist/Clowder AI.exe',
        'node/node.exe',
      ];
      const v1Hashes = Object.fromEntries(v1KeepFiles.map((relative) => [relative, sha256(join(v1Target, relative))]));
      const precious = join(context.localAppData, 'Clowder AI', 'data', 'precious.txt');
      writeText(precious, 'upgrade must preserve user data\n');
      const preciousBefore = sha256(precious);

      const second = invokeInstaller(context, { zipPath: v2.zipPath, checksumPath: sumsPath });
      assert.equal(second.status, 0, second.stdout + second.stderr);
      assert.equal(second.receipt.success, true);
      assert.equal(second.receipt.reused, false);
      assert.equal(second.receipt.version, '2.0.0');
      assert.equal(second.receipt.directory, v2Target);
      assert.equal(existsSync(v2Target), true);
      assert.equal(
        await waitForAlive(oldPid, false, 3000),
        true,
        `old slot node.exe (pid ${oldPid}) should have been stopped`,
      );
      assert.equal(
        await waitForAlive(oldRedisPid, false, 3000),
        true,
        `old slot redis-server.exe (pid ${oldRedisPid}) should have been stopped`,
      );
      assert.equal(isAlive(unrelatedPid), true, 'unrelated node.exe outside the installation must not be killed');
      for (const [relative, hash] of Object.entries(v1Hashes)) {
        assert.equal(sha256(join(v1Target, relative)), hash, `v1 file changed unexpectedly: ${relative}`);
      }
      assert.equal(existsSync(join(v1Target, 'hold.js')), true, 'v1 slot files must remain after v2 install');
      assert.equal(sha256(precious), preciousBefore, 'user data under %LOCALAPPDATA%\\Clowder AI must stay untouched');

      const exePath = join(v2Target, 'desktop-dist', 'Clowder AI.exe');
      for (const lnk of [
        join(context.shortcutDir, 'Clowder AI.lnk'),
        join(context.startMenuDir, 'Clowder AI', 'Clowder AI.lnk'),
      ]) {
        assert.equal(normalizedPath(readShortcut(lnk).TargetPath), normalizedPath(exePath));
      }
      const current = JSON.parse(readFileSync(join(context.destination, 'current-installation.json'), 'utf8'));
      assert.equal(current.directory, v2Target);
      assert.equal(current.version, '2.0.0');
      assert.equal(JSON.parse(readFileSync(join(v2Target, 'installation.json'), 'utf8')).archiveSha256, v2.sha256);

      // v1 -> v2 slot upgrade re-points Clowder-owned skills junctions; the user's
      // real .codex\skills directory stays a real directory with its content.
      for (const profileDir of ['.claude', '.gemini', '.kimi']) {
        assert.equal(
          normalizedPath(readJunction(join(context.profileRoot, profileDir, 'skills')).Target),
          normalizedPath(join(v2Target, 'cat-cafe-skills')),
        );
      }
      const realSkills = lstatSync(userSkills);
      assert.equal((realSkills.attributes & 0x400) === 0, true, '.codex\\skills must remain a real directory');
      assert.equal(readFileSync(join(userSkills, 'keep.txt'), 'utf8'), 'keep-me\n');
      assertNoStaging(context.destination);
    } finally {
      // Kill the unrelated sentinel while the temp tree still exists so its
      // working directory cannot hold the teardown open.
      killPid(oldPid);
      killPid(oldRedisPid);
      killPid(unrelatedPid);
      await waitForAlive(unrelatedPid, false, 5000);
    }
  },
);

test(
  'scenario 6: same-version rebuilds go to a suffixed slot and inplace swaps current atomically',
  { skip: !windows, timeout: 180000 },
  (t) => {
    const context = createIsolatedContext(t);
    const dirA = join(context.base, 'rebuild-a');
    const dirB = join(context.base, 'rebuild-b');
    ensureDir(dirA);
    ensureDir(dirB);
    const a = createPortableZip(dirA, { version: '1.2.3', exeLabel: 'rebuild-a' });
    const b = createPortableZip(dirB, { version: '1.2.3', exeLabel: 'rebuild-b' });
    writeSums(join(dirA, 'SHA256SUMS.txt'), [a]);
    writeSums(join(dirB, 'SHA256SUMS.txt'), [b]);

    // (a) slot mode: same version, different archive hash -> v1.2.3-<sha8>, original slot untouched.
    const slotFirst = invokeInstaller(context, { zipPath: a.zipPath, checksumPath: join(dirA, 'SHA256SUMS.txt') });
    assert.equal(slotFirst.status, 0, slotFirst.stdout + slotFirst.stderr);
    const baseSlot = join(context.destination, 'v1.2.3');
    const baseExeBefore = sha256(join(baseSlot, 'desktop-dist', 'Clowder AI.exe'));
    const baseRecordBefore = readFileSync(join(baseSlot, 'installation.json'), 'utf8');
    const slotSecond = invokeInstaller(context, { zipPath: b.zipPath, checksumPath: join(dirB, 'SHA256SUMS.txt') });
    assert.equal(slotSecond.status, 0, slotSecond.stdout + slotSecond.stderr);
    const suffixedSlot = join(context.destination, `v1.2.3-${b.sha256.slice(0, 8)}`);
    assert.equal(slotSecond.receipt.success, true);
    assert.equal(slotSecond.receipt.reused, false);
    assert.equal(slotSecond.receipt.directory, suffixedSlot);
    assert.equal(existsSync(suffixedSlot), true);
    assert.equal(
      sha256(join(baseSlot, 'desktop-dist', 'Clowder AI.exe')),
      baseExeBefore,
      'original same-version slot was overwritten',
    );
    assert.equal(readFileSync(join(baseSlot, 'installation.json'), 'utf8'), baseRecordBefore);
    assert.equal(JSON.parse(readFileSync(join(suffixedSlot, 'installation.json'), 'utf8')).archiveSha256, b.sha256);
    assert.equal(
      normalizedPath(readShortcut(join(context.shortcutDir, 'Clowder AI.lnk')).TargetPath),
      normalizedPath(join(suffixedSlot, 'desktop-dist', 'Clowder AI.exe')),
    );
    assertNoStaging(context.destination);

    // (b) inplace mode: current is replaced in the same path, old .prev removed.
    const inplaceContext = { ...context, destination: join(context.base, 'inplace-install', 'ClowderAI') };
    const inplaceFirst = invokeInstaller(inplaceContext, {
      zipPath: a.zipPath,
      checksumPath: join(dirA, 'SHA256SUMS.txt'),
      mode: 'inplace',
    });
    assert.equal(inplaceFirst.status, 0, inplaceFirst.stdout + inplaceFirst.stderr);
    const currentTarget = join(inplaceContext.destination, 'current');
    assert.equal(inplaceFirst.receipt.directory, currentTarget);
    assert.equal(JSON.parse(readFileSync(join(currentTarget, 'installation.json'), 'utf8')).archiveSha256, a.sha256);
    assert.equal(JSON.parse(readFileSync(join(currentTarget, 'installation.json'), 'utf8')).mode, 'inplace');
    const inplaceSecond = invokeInstaller(inplaceContext, {
      zipPath: b.zipPath,
      checksumPath: join(dirB, 'SHA256SUMS.txt'),
      mode: 'inplace',
    });
    assert.equal(inplaceSecond.status, 0, inplaceSecond.stdout + inplaceSecond.stderr);
    assert.equal(inplaceSecond.receipt.success, true);
    assert.equal(inplaceSecond.receipt.reused, false);
    assert.equal(inplaceSecond.receipt.directory, currentTarget);
    assert.equal(
      readFileSync(join(currentTarget, 'desktop-dist', 'Clowder AI.exe'), 'utf8'),
      'fixture desktop exe 1.2.3 rebuild-b',
    );
    const inplaceRecord = JSON.parse(readFileSync(join(currentTarget, 'installation.json'), 'utf8'));
    assert.equal(inplaceRecord.archiveSha256, b.sha256);
    assert.equal(inplaceRecord.mode, 'inplace');
    assert.equal(
      JSON.parse(readFileSync(join(inplaceContext.destination, 'current-installation.json'), 'utf8')).directory,
      currentTarget,
    );
    assertNoStaging(inplaceContext.destination);
    assert.equal(existsSync(join(currentTarget, 'scripts', 'node_modules')), true);
    assert.equal(
      normalizedPath(readShortcut(join(context.shortcutDir, 'Clowder AI.lnk')).TargetPath),
      normalizedPath(join(currentTarget, 'desktop-dist', 'Clowder AI.exe')),
    );
  },
);

test(
  'scenario 6b: an inplace initialization failure restores the previous current slot',
  { skip: !windows, timeout: 180000 },
  (t) => {
    const context = createIsolatedContext(t);
    const dirA = join(context.base, 'rollback-a');
    const dirB = join(context.base, 'rollback-b');
    ensureDir(dirA);
    ensureDir(dirB);
    const a = createPortableZip(dirA, { version: '1.0.0', exeLabel: 'rollback-a' });
    // Build a second ZIP whose post-install script fails after extraction.
    const staging = join(dirB, 'staging-fail');
    createPayload(staging, { version: '2.0.0', exeLabel: 'rollback-b' });
    writeText(
      join(staging, 'scripts', 'post-install-offline.ps1'),
      "Write-Error 'fixture forced initialization failure'\nexit 7\n",
    );
    const bZip = join(dirB, 'ClowderAI-2.0.0.zip');
    const packed = spawnSync(tarExe, ['-a', '-c', '-f', bZip, '-C', staging, '.'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    rmSync(staging, { recursive: true, force: true });
    const b = { zipPath: bZip, sha256: sha256(bZip) };
    writeSums(join(dirA, 'SHA256SUMS.txt'), [a]);
    writeSums(join(dirB, 'SHA256SUMS.txt'), [b]);

    const first = invokeInstaller(context, {
      zipPath: a.zipPath,
      checksumPath: join(dirA, 'SHA256SUMS.txt'),
      mode: 'inplace',
    });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const currentTarget = join(context.destination, 'current');
    const aExeBefore = sha256(join(currentTarget, 'desktop-dist', 'Clowder AI.exe'));
    const aRecordBefore = readFileSync(join(currentTarget, 'installation.json'), 'utf8');
    const second = invokeInstaller(context, {
      zipPath: b.zipPath,
      checksumPath: join(dirB, 'SHA256SUMS.txt'),
      mode: 'inplace',
    });
    assert.notEqual(second.status, 0, second.stdout + second.stderr);
    assert.ok(second.receipt);
    assert.equal(second.receipt.success, false);
    assert.match(second.receipt.error, /post-install-offline\.ps1 failed|fixture forced initialization failure/i);
    assert.equal(
      sha256(join(currentTarget, 'desktop-dist', 'Clowder AI.exe')),
      aExeBefore,
      'failed inplace install must restore old current',
    );
    assert.equal(readFileSync(join(currentTarget, 'installation.json'), 'utf8'), aRecordBefore);
    const current = JSON.parse(readFileSync(join(context.destination, 'current-installation.json'), 'utf8'));
    assert.equal(current.directory, currentTarget);
    assert.equal(current.version, '1.0.0');
    assert.equal(
      normalizedPath(readShortcut(join(context.shortcutDir, 'Clowder AI.lnk')).TargetPath),
      normalizedPath(join(currentTarget, 'desktop-dist', 'Clowder AI.exe')),
    );
    assert.deepEqual(
      listStagingEntries(context.destination).filter((name) => name.startsWith('.prev-')),
      [],
    );
    // Failed staging is retained for diagnosis.
    const stagingDirs = listStagingEntries(context.destination).filter((name) => name.startsWith('.install-'));
    assert.equal(stagingDirs.length, 1);
    const failedDir = join(context.destination, stagingDirs[0]);
    assert.equal(existsSync(join(failedDir, 'failed-app', 'desktop-dist', 'Clowder AI.exe')), true);
  },
);

test(
  'long path preflight blocks extraction when LongPathsEnabled is off and the projected path is >= 248',
  { skip: !windows, timeout: 180000 },
  (t) => {
    const context = createIsolatedContext(t);
    const artifact = createPortableZip(context.base, { version: '1.2.3', exeLabel: 'longpath' });
    const sumsPath = join(context.base, 'SHA256SUMS.txt');
    writeSums(sumsPath, [artifact]);

    let longDestination = join(context.base, 'very-long-destination');
    while (join(longDestination, 'v1.2.3').length < 240) {
      longDestination = join(longDestination, `segment-${'x'.repeat(30)}`);
    }
    const blocked = invokeInstaller(context, {
      zipPath: artifact.zipPath,
      checksumPath: sumsPath,
      destination: longDestination,
      extraArgs: ['-LongPathsEnabledOverride', '0'],
    });
    assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
    assert.ok(blocked.receipt);
    assert.equal(blocked.receipt.success, false);
    assert.match(blocked.receipt.error, /Long path preflight failed|LongPathsEnabled/i);
    assert.match(blocked.receipt.error, /-Destination C:\\ClowderAI/i);
    assert.equal(existsSync(longDestination), false, 'long path preflight must fail before creating the destination');
    assert.equal(existsSync(context.shortcutDir + '/Clowder AI.lnk'), false);

    // The same threshold check does not block a normal short destination.
    const allowed = invokeInstaller(context, {
      zipPath: artifact.zipPath,
      checksumPath: sumsPath,
      extraArgs: ['-LongPathsEnabledOverride', '0'],
    });
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.equal(allowed.receipt.success, true);
  },
);

test(
  'checksum handling fails closed without a checksum file and honours the explicit diagnostics escape',
  { skip: !windows },
  (t) => {
    const context = createIsolatedContext(t);
    const artifact = createPortableZip(context.base, { version: '1.2.3', exeLabel: 'nochecksum' });

    const blocked = invokeInstaller(context, { zipPath: artifact.zipPath });
    assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
    assert.ok(blocked.receipt);
    assert.equal(blocked.receipt.success, false);
    assert.match(blocked.receipt.error, /No SHA256SUMS\.txt or build-manifest\.json|checksum/i);
    assert.equal(existsSync(context.destination), false, 'missing checksum must not create the destination');

    const allowed = invokeInstaller(context, {
      zipPath: artifact.zipPath,
      extraArgs: ['-SkipChecksum'],
    });
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.equal(allowed.receipt.success, true);
    assert.equal(allowed.receipt.checksumVerified, false);
    assert.equal(allowed.receipt.checksumSource, 'skipped');
  },
);

test(
  'auto discovery prefers the ZIP recorded by a builder manifest beside the script',
  { skip: !windows, timeout: 180000 },
  (t) => {
    const context = createIsolatedContext(t);
    const releaseDir = join(context.base, 'release with manifest');
    ensureDir(releaseDir);
    copyFileSync(installerPs1, join(releaseDir, 'install-clowder.ps1'));
    copyFileSync(installerBat, join(releaseDir, 'install-clowder.bat'));
    const wanted = createPortableZip(releaseDir, { version: '1.2.3', exeLabel: 'wanted' });
    const newer = createPortableZip(releaseDir, { version: '9.9.9', exeLabel: 'newer' });
    assert.ok(newer.zipPath);
    writeJson(join(releaseDir, 'build-manifest.json'), {
      schemaVersion: 1,
      sourceSha: fixtureSha,
      version: '1.2.3',
      portableZip: { path: 'dist/ClowderAI-1.2.3.zip', sizeBytes: 1, sha256: wanted.sha256 },
    });
    // CWD and profile fallbacks are empty; discovery must use the script directory manifest.
    const run = invokeInstaller(context, {
      ps1: join(releaseDir, 'install-clowder.ps1'),
      resultPath: join(context.base, 'auto-discover-result.json'),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.ok(run.receipt);
    assert.equal(run.receipt.success, true);
    assert.equal(run.receipt.version, '1.2.3');
    assert.equal(run.receipt.zipName, 'ClowderAI-1.2.3.zip');
    assert.equal(run.receipt.checksumSource, 'build-manifest.json');
    assert.equal(run.receipt.sourceSha, fixtureSha);
    assert.equal(run.receipt.directory, join(context.destination, 'v1.2.3'));
  },
);

test(
  'install-clowder.bat handles spaces, CJK and parentheses in its path and prints the GPO fallback hint',
  { skip: !windows, timeout: 120000 },
  (t) => {
    const context = createIsolatedContext(t);
    const specialDir = join(context.base, 'Clowder (1) 中文目录');
    ensureDir(specialDir);
    copyFileSync(installerPs1, join(specialDir, 'install-clowder.ps1'));
    copyFileSync(installerBat, join(specialDir, 'install-clowder.bat'));

    // Failure path: PowerShell reports a missing ZIP, the batch prints the
    // actionable manual extraction fallback and waits on pause (newline fed).
    const batPath = join(specialDir, 'install-clowder.bat');
    const args = [
      `-ZipPath "${join(specialDir, 'missing.zip')}"`,
      '-NoLaunch',
      '-SkipHooks',
      `-Destination "${join(context.base, 'bat-dest')}"`,
      `-ShortcutDir "${context.shortcutDir}"`,
      `-StartMenuDir "${context.startMenuDir}"`,
      `-UserProfileRoot "${context.profileRoot}"`,
      `-ResultPath "${join(context.base, 'bat-result.json')}"`,
      '-SkipSystemDiscovery',
    ].join(' ');
    const run = spawnSync('cmd.exe', ['/d', '/c', `call "${batPath}" ${args}`], {
      encoding: 'utf8',
      input: '\r\n',
      windowsHide: true,
      timeout: 90000,
      cwd: context.base,
      env: isolatedEnv(context.base),
      windowsVerbatimArguments: true,
    });
    assert.notEqual(run.status, 0, run.stdout + run.stderr);
    const combined = run.stdout + run.stderr;
    assert.match(combined, /Clowder AI installation failed/i);
    assert.match(combined, /Press any key to close\.\.\./);
    assert.match(
      combined,
      /请右键解压同目录的 ClowderAI-\*\.zip 到 D:\\ClowderAI（或 C:\\ClowderAI），再双击目录内的 start\.bat 即可直接运行/,
    );
    const receipt = JSON.parse(readFileSync(join(context.base, 'bat-result.json'), 'utf8'));
    assert.equal(receipt.success, false);
    assert.match(receipt.error, /Portable ZIP file was not found/i);

    // Success path from the same special-character directory: auto-discovery
    // finds the ZIP and SHA256SUMS beside the script, installs and exits without
    // waiting on pause.
    const artifact = createPortableZip(specialDir, { version: '1.2.3', exeLabel: 'bat-success' });
    writeSums(join(specialDir, 'SHA256SUMS.txt'), [artifact]);
    const successResultPath = join(context.base, 'bat-success-result.json');
    const successArgs = [
      '-NoLaunch',
      '-SkipHooks',
      `-Destination "${join(context.base, 'bat-success-dest')}"`,
      `-ShortcutDir "${context.shortcutDir}"`,
      `-StartMenuDir "${context.startMenuDir}"`,
      `-UserProfileRoot "${context.profileRoot}"`,
      `-ResultPath "${successResultPath}"`,
    ].join(' ');
    const success = spawnSync('cmd.exe', ['/d', '/c', `call "${batPath}" ${successArgs}`], {
      encoding: 'utf8',
      input: '\r\n',
      windowsHide: true,
      timeout: 90000,
      cwd: context.base,
      env: isolatedEnv(context.base),
      windowsVerbatimArguments: true,
    });
    assert.equal(success.status, 0, success.stdout + success.stderr);
    assert.match(success.stdout + success.stderr, /Clowder AI installed successfully\./);
    const successReceipt = JSON.parse(readFileSync(successResultPath, 'utf8'));
    assert.equal(successReceipt.success, true);
    assert.equal(successReceipt.version, '1.2.3');
    assert.equal(successReceipt.zipName, 'ClowderAI-1.2.3.zip');
    assert.equal(successReceipt.directory, join(context.base, 'bat-success-dest', 'v1.2.3'));
  },
);
