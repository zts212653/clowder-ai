const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');
const { createWindowRecoveryController } = require('./window-recovery');

test('second-instance shutdown accepts only the same installation and user-data identity', () => {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const start = source.indexOf("app.on('second-instance'");
  const end = source.indexOf("\napp.on('ready'", start);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'install-identity-'));
  try {
    const root = path.join(base, 'install');
    const userData = path.join(base, 'instance');
    fs.mkdirSync(root);
    fs.mkdirSync(userData);
    let handler,
      quits = 0;
    const context = {
      app: {
        on: (_name, callback) => {
          handler = callback;
        },
        getPath: () => userData,
      },
      PROJECT_ROOT: root,
      QUIT_FOR_UPDATE_ARG: '--quit-owned-installation',
      dbg: () => {},
      quitApp: () => {
        quits++;
      },
      windowRecovery: createWindowRecoveryController({
        getState: () => ({ phase: 'ready', mainWindow: null, splashWindow: null, services: null, isQuitting: false }),
        createMainWindow: async () => {},
        quitArg: '--quit-owned-installation',
        isShutdownRequest: (...args) => require('./installation-lifecycle').isInstallationShutdownRequest(...args),
        projectRoot: root,
        getUserDataRoot: () => userData,
        quitApp: () => {
          quits++;
        },
        dbg: () => {},
      }),
    };
    vm.runInNewContext(source.slice(start, end), context);
    const args = ['exe', '--quit-owned-installation'];
    handler(null, args, '', { installRoot: path.join(base, 'other'), userDataRoot: userData });
    handler(null, args, '', { installRoot: root, userDataRoot: path.join(base, 'other-data') });
    handler(null, args, '', undefined);
    handler(null, ['exe', '--quit-for-update'], '', { installRoot: root, userDataRoot: userData });
    assert.equal(quits, 0, 'foreign or missing identity cannot shut down this app');
    handler(null, ['exe', '--quit-owned-installation'], '', { installRoot: root, userDataRoot: userData });
    assert.equal(quits, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('second-instance renderer recreation reports failures instead of creating an unhandled rejection', async () => {
  const failure = new Error('controlled renderer load failure');
  let reported;
  const controller = createWindowRecoveryController({
    getState: () => ({ phase: 'ready', mainWindow: null, splashWindow: null, services: {}, isQuitting: false }),
    createMainWindow: async () => {
      throw failure;
    },
    quitArg: '--quit-owned-installation',
    isShutdownRequest: () => false,
    projectRoot: '/tmp/install',
    getUserDataRoot: () => '/tmp/user-data',
    quitApp: () => {},
    dbg: () => {},
    onRecoveryError: (error) => {
      reported = error;
    },
  });
  controller.handleSecondInstance(['clowder-ai.exe'], undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reported, failure);
});

test(
  'Windows cleanup stops a test-owned install process and preserves its sibling control',
  { skip: process.platform !== 'win32' },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'install-stop-'));
    const root = path.join(base, 'install');
    const sibling = path.join(base, 'install-other');
    const children = [];
    try {
      for (const dir of [root, sibling]) {
        fs.mkdirSync(dir);
        const executable = path.join(dir, 'Clowder AI.exe');
        fs.copyFileSync(process.execPath, executable);
        const child = spawn(executable, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        children.push(child);
      }
      const script = path.join(__dirname, 'scripts/stop-installed-desktop.ps1');
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-AppDir', root];
      assert.equal(
        JSON.parse(execFileSync('powershell.exe', [...args, '-InspectOnly'], { encoding: 'utf8' }).trim()),
        children[0].pid,
      );
      const alias = path.join(base, 'alias');
      fs.symlinkSync(root, alias, 'junction');
      assert.equal(
        JSON.parse(
          execFileSync('powershell.exe', [...args.slice(0, -1), alias, '-InspectOnly'], { encoding: 'utf8' }).trim(),
        ),
        children[0].pid,
      );
      execFileSync('powershell.exe', [...args, '-WaitSeconds', '0'], { timeout: 10000 });
      await new Promise((resolve) => {
        if (children[0].exitCode !== null) resolve();
        else children[0].once('exit', resolve);
      });
      assert.doesNotThrow(() => process.kill(children[1].pid, 0), 'sibling installation remains running');
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await Promise.all(
        children.map((child) =>
          child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve)),
        ),
      );
      await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
  },
);

test(
  'Windows cleanup stops orphan node processes referencing the install dir by CommandLine and preserves sibling processes',
  { skip: process.platform !== 'win32' },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'install-cmdline-stop-'));
    const root = path.join(base, 'install');
    const sibling = path.join(base, 'install-other');
    const children = [];
    try {
      for (const dir of [root, sibling]) {
        const entryDir = path.join(dir, 'packages', 'api', 'dist');
        fs.mkdirSync(entryDir, { recursive: true });
        const holdScript = path.join(entryDir, 'index.js');
        fs.writeFileSync(holdScript, 'setInterval(()=>{},1000);');
        const child = spawn(process.execPath, [holdScript], { stdio: 'ignore', windowsHide: true });
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        children.push(child);
      }
      const script = path.join(__dirname, 'scripts/stop-installed-desktop.ps1');
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-AppDir', root];
      assert.equal(
        JSON.parse(execFileSync('powershell.exe', [...args, '-InspectOnly'], { encoding: 'utf8' }).trim()),
        children[0].pid,
      );
      execFileSync('powershell.exe', [...args, '-WaitSeconds', '0'], { timeout: 15000 });
      await new Promise((resolve) => {
        if (children[0].exitCode !== null) resolve();
        else children[0].once('exit', resolve);
      });
      assert.doesNotThrow(() => process.kill(children[1].pid, 0), 'sibling installation node process remains running');
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await Promise.all(
        children.map((child) =>
          child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve)),
        ),
      );
      await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
  },
);

test('installer and uninstaller use the same installation-scoped shutdown script', () => {
  const installer = fs.readFileSync(path.join(__dirname, 'installer/cat-cafe.iss'), 'utf8');
  const preparation = fs.readFileSync(path.join(__dirname, 'installer/install-preparation.iss'), 'utf8');
  const uninstall = fs.readFileSync(path.join(__dirname, 'installer/uninstall-progress.iss'), 'utf8');
  assert.doesNotMatch(installer + preparation, /Stop-Process -Name/);
  assert.match(installer, /#include "install-preparation\.iss"/);
  assert.match(installer, /#include "uninstall-progress\.iss"/);
  assert.match(uninstall, /stop-installed-desktop\.ps1/);
  assert.match(uninstall, /CurUninstallStepChanged[\s\S]*usUninstall[\s\S]*UninstallStopping/);
  assert.match(preparation, /PrepareToInstall[\s\S]*stop-installed-desktop\.ps1/);
  assert.match(installer, /Source: "\.\.\\scripts\\uninstall-cleanup\.cjs"; DestDir: "\{app\}\\scripts"/);
  const uninstallDelete = installer.match(/\[UninstallDelete\]([\s\S]*?)(?=^\[)/m)?.[1] ?? '';
  assert.match(uninstallDelete, /Name: "\{app\}\\packages"/);
  assert.match(uninstallDelete, /Name: "\{app\}\\desktop-dist"/);
  assert.match(uninstallDelete, /Name: "\{app\}\\node"/);
  assert.match(uninstallDelete, /Name: "\{app\}\\bundled"/);
  assert.match(uninstallDelete, /Type: dirifempty; Name: "\{app\}\\scripts\\node_modules"/);
  assert.doesNotMatch(uninstallDelete, /filesandordirs; Name: "\{app\}\\scripts\\node_modules"/);
  assert.doesNotMatch(installer, /\[UninstallRun\]/);
  const script = fs.readFileSync(path.join(__dirname, 'scripts/stop-installed-desktop.ps1'), 'utf8');
  assert.match(script, /StartsWith\(\$installPrefix, \[System\.StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(script, /--quit-owned-installation/);
  assert.doesNotMatch(script, /ArgumentList '--quit-for-update'/);
  const outgoing = script.match(/ArgumentList '([^']+)'/)[1];
  assert.equal(
    ['exe', outgoing].includes('--quit-for-update'),
    false,
    'old receiver cannot interpret the new request as legacy quit',
  );
  assert.doesNotMatch(script, /Stop-Process -Name/);
});

test('post-install launch runs as the original user after an elevated installation', () => {
  const installer = fs.readFileSync(path.join(__dirname, 'installer/cat-cafe.iss'), 'utf8');
  const launch = installer.match(
    /; Offer to launch after interactive install[\s\S]*?Description: "Launch \{#MyAppName\}";[^\r\n]+/,
  );
  assert.ok(launch, 'production installer must keep a post-install launch entry');
  assert.match(launch[0], /Flags: postinstall nowait skipifsilent runasoriginaluser/);
});

test('installer prefers a fixed local D: drive for new installs and falls back to Program Files', () => {
  const installer = fs.readFileSync(path.join(__dirname, 'installer/cat-cafe.iss'), 'utf8');
  assert.match(installer, /^DefaultDirName=\{code:GetDefaultInstallDir\}$/m);
  assert.match(installer, /external 'GetDriveTypeW@kernel32\.dll stdcall setuponly'/);
  assert.match(installer, /\bDRIVE_FIXED\s*=\s*3;/);
  const policy = installer.split('function GetDefaultInstallDir(')[1].split('end;')[0];
  assert.match(
    policy,
    /if \(GetDriveTypeW\('D:\\'\) = DRIVE_FIXED\) and DirExists\('D:\\'\) then\s+Result := 'D:\\ClowderAI'/,
  );
  assert.match(policy, /else\s+Result := ExpandConstant\('\{autopf\}\\ClowderAI'\);/);
});

test('installer upgrades an existing installation in place and explains the retained data directory', () => {
  const installer = fs.readFileSync(path.join(__dirname, 'installer/cat-cafe.iss'), 'utf8');
  const installDirectory = fs.readFileSync(path.join(__dirname, 'installer/install-directory.iss'), 'utf8');
  const setup = installer.split('[Setup]')[1].split(/\r?\n\[/)[0];
  assert.match(installer, /^#include "install-directory\.iss"$/m);
  assert.match(setup, /^\s*UsePreviousAppDir\s*=\s*yes\s*$/im);
  assert.match(setup, /^\s*DisableDirPage\s*=\s*no\s*$/im);
  assert.match(installDirectory, /ExistingInstallDir\s*:=\s*WizardForm\.PrevAppDir/);
  assert.match(installDirectory, /DirExists\s*\(\s*ExistingInstallDir\s*\)/);
  assert.match(installDirectory, /WizardForm\.DirEdit\.Text\s*:=\s*ExistingInstallDir/);
  assert.match(
    installDirectory,
    /\(PageID\s*=\s*wpSelectDir\)\s*and\s*\(ExistingInstallDir\s*<>\s*''\)/,
    'the directory page may be skipped only for an existing installation',
  );
  assert.match(installDirectory, /CustomMessage\('SetupExistingInstallation'\)/);
  assert.match(installDirectory, /Pos\(Explanation,\s*WizardForm\.ReadyMemo\.Text\)\s*=\s*0/);
});

test('installer replaces package-owned Redis binaries on upgrade instead of trusting PE FileVersion', () => {
  const installer = fs.readFileSync(path.join(__dirname, 'installer/cat-cafe.iss'), 'utf8');
  const installDelete = installer.match(/\[InstallDelete\]([\s\S]*?)(?=^\[)/m)?.[1] ?? '';
  const files = installer.match(/\[Files\]([\s\S]*?)(?=^\[)/m)?.[1] ?? '';
  assert.match(
    installDelete,
    /Type: filesandordirs; Name: "\{app\}\\\.cat-cafe\\redis\\windows"/,
    'upgrade must remove the old package-owned Redis tree before payload replacement',
  );
  const redisDelete = installDelete.indexOf('{app}\\.cat-cafe\\redis\\windows');
  assert.ok(redisDelete > installDelete.indexOf('BeforeInstall: BeginPayloadReplacement'));
  assert.ok(redisDelete < installDelete.indexOf('AfterInstall: EndPayloadReplacement'));
  assert.doesNotMatch(
    installDelete,
    /Name: "\{app\}\\\.cat-cafe"(?!\\redis\\windows)/,
    'Redis cleanup must target only package binaries, never the user data root',
  );
  const redisSource = files.match(
    /Source: "\.\.\\\.\.\\bundled\\redis\\\*";\s+DestDir: "\{app\}\\\.cat-cafe\\redis\\windows";[\s\S]*?Flags:[^\r\n]*/,
  )?.[0];
  assert.ok(redisSource, 'installer must package the locked Windows portable Redis payload');
  assert.match(redisSource, /\bignoreversion\b/);
  assert.match(redisSource, /\brecursesubdirs\b/);
  assert.match(redisSource, /\bcreateallsubdirs\b/);
});

test('isolated install records host client homes without copying credentials', () => {
  const script = fs.readFileSync(path.join(__dirname, 'scripts/configure-desktop-instance.ps1'), 'utf8');
  assert.match(script, /client-homes\.json/);
  for (const key of ['claude', 'codex', 'dsh', 'kimi', 'pi']) assert.match(script, new RegExp(`\\b${key}\\s*=`));
  assert.match(script, /Test-Path -LiteralPath \$target/);
  assert.match(script, /Move-Item -LiteralPath \$temporary -Destination \$target/);
  assert.doesNotMatch(script, /Copy-Item[^\r\n]+\.credentials|auth\.json/);
});
