const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { runNativeCommand, withTempRoot } = require('./test-helpers/native-installer-fixture.cjs');

const compiler = [
  process.env.ISCC_EXE,
  'C:\\Program Files\\Inno Setup 7\\ISCC.exe',
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
].find((candidate) => candidate && fs.existsSync(candidate));

const native = {
  skip: process.platform !== 'win32' || !compiler ? 'Requires Windows and native Inno' : false,
};

// Embed the production callbacks and their default messages. The probe does
// not require the optional Chinese language pack to be installed.
const installerSource = fs.readFileSync(path.join(__dirname, 'installer/cat-cafe.iss'), 'utf8');
const extractionOutput = installerSource.slice(
  installerSource.indexOf('procedure ExtractionOutput'),
  installerSource.indexOf('#include "install-preparation.iss"'),
);
const messages = installerSource
  .split('[CustomMessages]')[1]
  .split('[Dirs]')[0]
  .split(/\r?\n/)
  .filter((line) => !line.startsWith('chinese_simplified.'))
  .join('\n');
const installDelete = installerSource.split('[InstallDelete]')[1].split('[UninstallDelete]')[0];

// Use real Inno execution and test-only PowerShell helper payloads.
async function writeProbe(root, { createAppDir = false, privileges = 'lowest', helpers }) {
  const helperSources = [
    ...helpers,
    {
      name: 'resolve-install-path.ps1',
      body: fs.readFileSync(path.join(__dirname, 'scripts/resolve-install-path.ps1'), 'utf8'),
    },
  ]
    .map(({ name, body }) => {
      const helper = path.join(root, name);
      fs.writeFileSync(helper, body, 'utf8');
      return `Source: "${helper}"; Flags: dontcopy`;
    })
    .join('\n');
  const script = path.join(root, 'probe.iss');
  fs.writeFileSync(
    script,
    `[Setup]
AppName=PR1519 Preparation Log Probe
AppVersion=1.0.0
DefaultDirName=${path.join(root, 'program')}
CreateAppDir=${createAppDir ? 'yes' : 'no'}
Uninstallable=no
PrivilegesRequired=${privileges}
${privileges === 'admin' ? 'ArchitecturesInstallIn64BitMode=x64compatible' : ''}
UsePreviousAppDir=no
OutputDir=${root}
OutputBaseFilename=probe
Compression=none
SetupLogging=yes
[CustomMessages]
${messages}
[Files]
${helperSources}
[InstallDelete]
${installDelete}
[Code]
#include "${path.join(__dirname, 'installer/install-directory.iss')}"
#include "${path.join(__dirname, 'installer/runtime-failure.iss')}"
${extractionOutput}
#include "${path.join(__dirname, 'installer/install-preparation.iss')}"
`,
    'utf8',
  );
  const compiled = await runNativeCommand(root, 'compile', compiler, ['/Q', script]);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
}

async function runProbe(root, args = []) {
  const log = path.join(root, 'setup.log');
  const installed = await runNativeCommand(
    root,
    'setup',
    path.join(root, 'probe.exe'),
    ['/SP-', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/LOG=${log}`, ...args],
    // Cold Windows PowerShell startup on hosted CI is not a product SLA.
    // Keep it bounded, and fail with the real log plus owned-tree cleanup.
    { timeoutMs: 120000 },
  );
  assert.equal(fs.existsSync(log), true, installed.stdout + installed.stderr);
  return { installed, recorded: fs.readFileSync(log, 'utf8') };
}

const configureHelper = (body) => ({ name: 'configure-desktop-instance.ps1', body });
const stopHelper = { name: 'stop-installed-desktop.ps1', body: 'exit 0\n' };

test('native Setup provisions ordinary storage under the selected program directory', native, async () => {
  await withTempRoot('setup-install-storage-', async (root) => {
    const configureScript = fs.readFileSync(path.join(__dirname, 'scripts/configure-desktop-instance.ps1'), 'utf8');
    await writeProbe(root, { createAppDir: true, helpers: [configureHelper(configureScript), stopHelper] });
    const app = path.join(root, 'other install location');
    const { installed, recorded } = await runProbe(root, [`/DIR=${app}`]);
    assert.equal(installed.status, 0, recorded);
    const marker = JSON.parse(fs.readFileSync(path.join(app, 'desktop-data-root.json'), 'utf8'));
    assert.deepEqual(marker, { mode: 'install' });
    assert.equal(fs.statSync(path.join(app, 'user-state')).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(root, 'program', 'user-state')), false);
  });
});

test('native Setup checks the requesting account before marking an external data root', native, async () => {
  await withTempRoot('setup-external-owner-', async (root) => {
    const { execFileSync } = require('node:child_process');
    const system32 = path.join(process.env.SystemRoot, 'System32');
    const sid = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
    }).match(/,"(S-1-\d+(?:-\d+)+)"/)?.[1];
    assert.ok(sid);
    const foreign = path.join(root, 'foreign-owner');
    fs.mkdirSync(foreign);
    const own = path.join(root, 'owned 外置目录');
    fs.mkdirSync(own);
    const icacls = path.join(system32, 'icacls.exe');
    execFileSync(icacls, [foreign, '/setowner', '*S-1-5-32-545'], { stdio: 'pipe' });
    execFileSync(icacls, [own, '/setowner', `*${sid}`], { stdio: 'pipe' });
    const configureScript = fs.readFileSync(path.join(__dirname, 'scripts/configure-desktop-instance.ps1'), 'utf8');
    await writeProbe(root, { createAppDir: true, helpers: [configureHelper(configureScript), stopHelper] });

    const denied = path.join(root, 'denied');
    const rejected = await runProbe(root, [`/DIR=${denied}`, `/DesktopDataRoot=${foreign}`]);
    assert.equal(rejected.installed.status, 7, rejected.recorded);
    assert.match(rejected.recorded, /confirm it can access the external data folder/i);
    assert.equal(fs.existsSync(path.join(denied, 'desktop-data-root.json')), false);

    const app = path.join(root, 'install');
    const attached = await runProbe(root, [`/DIR=${app}`, `/DesktopDataRoot=${own}`]);
    assert.equal(attached.installed.status, 0, attached.recorded);
    assert.match(attached.recorded, /External data owner check: started=1, exit=0/);
    const marker = JSON.parse(fs.readFileSync(path.join(app, 'desktop-data-root.json'), 'utf8'));
    assert.deepEqual(marker, { dataRoot: fs.realpathSync.native(own), ownerSid: sid });
    assert.equal(attached.recorded.includes(Buffer.from(marker.dataRoot).toString('base64')), false);

    const groupOwned = path.join(root, 'administrators-owned');
    fs.mkdirSync(groupOwned);
    execFileSync(icacls, [groupOwned, '/setowner', '*S-1-5-32-544'], { stdio: 'pipe' });
    execFileSync(icacls, [groupOwned, '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], { stdio: 'pipe' });
    execFileSync(icacls, [groupOwned, '/inheritance:r'], { stdio: 'pipe' });
    const groupApp = path.join(root, 'group-install');
    const group = await runProbe(root, [`/DIR=${groupApp}`, `/DesktopDataRoot=${groupOwned}`]);
    assert.equal(group.installed.status, 0, group.recorded);
    assert.match(group.recorded, /External data owner check: started=1, exit=0/);
    const groupMarker = JSON.parse(fs.readFileSync(path.join(groupApp, 'desktop-data-root.json'), 'utf8'));
    assert.deepEqual(groupMarker, { dataRoot: fs.realpathSync.native(groupOwned), ownerSid: sid });
  });
});

test('native Setup reports a stable external-root helper failure without logging its raw output', native, async () => {
  await withTempRoot('setup-external-inspect-error-', async (root) => {
    const app = path.join(root, 'program');
    await writeProbe(root, {
      createAppDir: true,
      helpers: [
        configureHelper(
          [
            "'PRIVATE_STDOUT'",
            "[Console]::Error.WriteLine('PRIVATE_STDERR')",
            "[Console]::Error.WriteLine('CLOWDER_EXTERNAL_ROOT_NATIVE_CODE=1314')",
            'exit 71',
          ].join('\n'),
        ),
        stopHelper,
      ],
    });
    const { installed, recorded } = await runProbe(root, [`/DesktopDataRoot=${path.join(root, 'external')}`]);
    assert.equal(installed.status, 7, recorded);
    assert.match(recorded, /inspection failed: started=1, exit=71, captureError=0, stdoutLines=1, stderrLines=2/);
    assert.match(recorded, /inspection native error: 1314/);
    assert.match(recorded, /could not complete the external data folder check/i);
    assert.doesNotMatch(recorded, /PRIVATE_STDOUT|PRIVATE_STDERR|External data owner check:/);
    assert.equal(fs.existsSync(path.join(app, 'desktop-data-root.json')), false);
  });
});

test(
  'native elevated Setup gives a different standard account read-only access to its packaged helpers',
  { skip: native.skip || process.env.CAT_CAFE_NATIVE_INSTALLER_CROSS_ACCOUNT !== '1' },
  async (t) => {
    await withTempRoot('setup-cross-account-', async (root) => {
      const { setTimeout: delay } = require('node:timers/promises');
      const handoff = path.join(root, 'helper-dir.txt');
      const finished = path.join(root, 'reader-finished.txt');
      await writeProbe(root, {
        createAppDir: true,
        privileges: 'admin',
        helpers: [
          configureHelper(
            "if ($args -contains '-InspectExternalRoot') { 'YQ=='; $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $sid; $sid }\nexit 0\n",
          ),
          {
            ...stopHelper,
            body: [
              'param([string]$AppDir)',
              '$root = Split-Path $AppDir',
              "[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'private-control.txt'), 'fixture')",
              "[IO.File]::WriteAllText((Join-Path $root 'helper-dir.txt'), $PSScriptRoot)",
              '$deadline = (Get-Date).AddSeconds(60)',
              "while (-not (Test-Path -LiteralPath (Join-Path $root 'reader-finished.txt'))) {",
              '  if ((Get-Date) -ge $deadline) { exit 73 }',
              '  Start-Sleep -Milliseconds 100',
              '}',
              'exit 0',
            ].join('\n'),
          },
        ],
      });
      const setup = runProbe(root, [`/DesktopDataRoot=${path.join(root, 'external data')}`]);
      try {
        const deadline = Date.now() + 75000;
        while (!fs.existsSync(handoff) && Date.now() < deadline) await delay(100);
        assert.ok(fs.existsSync(handoff), 'Setup did not reach the protected helper directory');
        const helperDir = fs.readFileSync(handoff, 'utf8');
        const checker = path.join(__dirname, 'test-helpers/preparation-helper-access.ps1');
        const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
        const reader = await runNativeCommand(root, 'standard-reader', shell, [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          checker,
          '-HelperDirectory',
          helperDir,
        ]);
        assert.equal(reader.status, 0, reader.stdout + reader.stderr);
        const proof = JSON.parse(reader.stdout);
        assert.notEqual(proof.readerSid, proof.setupSid);
        t.diagnostic(reader.stdout.trim());
      } finally {
        fs.writeFileSync(finished, '');
        await setup;
      }
      const { installed, recorded } = await setup;
      assert.equal(installed.status, 0, recorded);
      assert.match(recorded, /Created protected temporary directory:/);
    });
  },
);

test('native Setup records the actual identity-helper error before refusing installation', native, async () => {
  await withTempRoot('pr1519-prepare-log-', async (root) => {
    await writeProbe(root, {
      // Only the helper result is a fault fixture: it must be the one failing.
      helpers: [
        configureHelper("[Console]::Error.WriteLine('PR1519_EXPECTED_IDENTITY_FAILURE'); exit 73\n"),
        stopHelper,
      ],
    });
    const { installed, recorded } = await runProbe(root);
    assert.equal(installed.status, 7, installed.stdout + installed.stderr);
    assert.match(recorded, /Unable to preserve the target installation identity/);
    assert.match(
      recorded,
      /PR1519_EXPECTED_IDENTITY_FAILURE/,
      'Setup must retain the helper stderr, not only a generic error',
    );
    assert.equal(fs.existsSync(path.join(root, 'program')), false);
  });
});

test(
  'native Setup rejects isolated ports without an InstanceRoot before creating the program directory',
  native,
  async () => {
    await withTempRoot('pr1519-prepare-args-', async (root) => {
      // CreateAppDir=yes makes this a real fail-closed check: a regression that
      // ignores the ports would let the install proceed and create the directory.
      await writeProbe(root, {
        createAppDir: true,
        helpers: [configureHelper("[Console]::Error.WriteLine('PR1519_HELPER_MUST_NOT_RUN'); exit 0\n"), stopHelper],
      });
      const { installed, recorded } = await runProbe(root, ['/FrontendPort=5150']);
      assert.equal(installed.status, 7, installed.stdout + installed.stderr);
      assert.match(recorded, /Identity helper rejected: isolated port parameters require DesktopInstanceRoot/);
      assert.doesNotMatch(
        recorded,
        /PR1519_HELPER_MUST_NOT_RUN/,
        'the identity helper must not run when isolated ports lack an instance root',
      );
      assert.equal(fs.existsSync(path.join(root, 'program')), false);
    });
  },
);

test('native Setup keeps identity-helper stderr in the setup log even when the helper succeeds', native, async () => {
  await withTempRoot('pr1519-prepare-stderr-', async (root) => {
    await writeProbe(root, {
      helpers: [configureHelper("[Console]::Error.WriteLine('PR1519_STDERR_RETAINED'); exit 0\n"), stopHelper],
    });
    const { installed, recorded } = await runProbe(root);
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    assert.match(recorded, /PR1519_STDERR_RETAINED/, 'helper stderr must reach the Setup log on the success path too');
    const completed = [...recorded.matchAll(/Setup stage ([\w-]+): finished, elapsedMs=\d+/g)].map((match) => match[1]);
    assert.deepEqual(completed, [
      'identity-extract',
      'path-resolver-extract',
      'identity-check',
      'shutdown-extract',
      'shutdown-graceful',
      'shutdown-elevated',
      'preparation',
      'payload-replacement',
    ]);
    assert.match(recorded, /Setup stage identity-check: finished, elapsedMs=\d+, started=1, exit=0/);
    assert.match(recorded, /Setup stage shutdown-graceful: finished, elapsedMs=\d+, started=1, exit=0/);
    assert.match(recorded, /Setup stage shutdown-elevated: finished, elapsedMs=\d+, started=1, exit=0/);
    assert.match(
      recorded,
      /Setup stage native-preparation: ready confirmed[\s\S]*Setup stage identity-extract: started/,
    );
    assert.match(
      recorded,
      /Setup stage shutdown-graceful: started[\s\S]*Setup stage shutdown-graceful: finished[\s\S]*Setup stage shutdown-elevated: started[\s\S]*Setup stage shutdown-elevated: finished[\s\S]*Setup stage payload-replacement: started/,
    );
    assert.doesNotMatch(recorded, /file-use-check|Windows Restart Manager handoff/);
    const noCloseApplications = await runProbe(root, ['/NOCLOSEAPPLICATIONS']);
    assert.equal(
      noCloseApplications.installed.status,
      0,
      noCloseApplications.installed.stdout + noCloseApplications.installed.stderr,
    );
    assert.doesNotMatch(noCloseApplications.recorded, /file-use-check|Windows Restart Manager handoff/);
  });
});

test('native Setup times a failed shutdown and refuses installation before replacement', native, async () => {
  await withTempRoot('issue1788-stop-log-', async (root) => {
    await writeProbe(root, {
      createAppDir: true,
      helpers: [configureHelper('exit 0\n'), { ...stopHelper, body: 'exit 74\n' }],
    });
    const { installed, recorded } = await runProbe(root);
    assert.equal(installed.status, 7, installed.stdout + installed.stderr);
    assert.match(recorded, /Setup stage shutdown-graceful: finished, elapsedMs=\d+, started=1, exit=74/);
    assert.match(recorded, /Setup stage shutdown-elevated: finished, elapsedMs=\d+, started=1, exit=74/);
    assert.match(recorded, /Unable to stop the target installation safely/);
    assert.doesNotMatch(recorded, /Setup stage payload-replacement: started/);
    assert.equal(fs.existsSync(path.join(root, 'program')), false);
  });
});

test('native Setup timeout reaps its bootstrap child before fixture removal', native, async () => {
  await withTempRoot('pr1519-prepare-timeout-', async (root) => {
    await writeProbe(root, {
      helpers: [configureHelper('Start-Sleep -Seconds 60; exit 0\n'), stopHelper],
    });
    await assert.rejects(
      runNativeCommand(
        root,
        'setup-timeout',
        path.join(root, 'probe.exe'),
        ['/SP-', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/LOG=${path.join(root, 'setup.log')}`],
        { timeoutMs: 2000 },
      ),
      (error) => {
        assert.match(error.message, /timed out/);
        assert.equal(error.cleanupError, undefined, 'tree termination must succeed, not only the timeout');
        assert.throws(() => process.kill(error.pid, 0), { code: 'ESRCH' });
        return true;
      },
    );
    // withTempRoot must actually remove the fixture; EPERM remains a failure.
  });
});
