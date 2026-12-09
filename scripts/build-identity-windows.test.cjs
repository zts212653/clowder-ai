const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

const skip = process.platform !== 'win32';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'build-identity-windows-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, '.gitignore'), 'dist/\npackages/web/public/sw.js\npackages/web/public/worker-*.js\n');
  mkdirSync(join(root, 'packages', 'web', 'public'), { recursive: true });
  writeFileSync(join(root, 'packages', 'web', 'public', 'source.txt'), 'tracked');
  git('init', '--quiet');
  git('add', 'package.json', '.gitignore', 'packages/web/public/source.txt');
  git(
    '-c',
    'user.name=Build Fixture',
    '-c',
    'user.email=build@fixture.invalid',
    'commit',
    '--quiet',
    '-m',
    'build fixture',
  );
  mkdirSync(join(root, 'packages', 'shared', 'dist'), { recursive: true });
  return { root, head: git('rev-parse', 'HEAD').trim() };
}

test('Windows builds hide the compiler and publish identity without a POSIX process query', { skip }, async (t) => {
  const { root, head } = fixture(t);
  const { spawn, execFileSync } = childProcess;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(options.detached, false);
    assert.equal(options.windowsHide, true);
    return spawn(command, args, options);
  });
  t.mock.method(childProcess, 'execFileSync', (command, ...args) => {
    assert.notEqual(command, 'ps', 'Windows builds must not use a POSIX process query');
    return execFileSync(command, ...args);
  });
  const { runBuildIdentity, stampPath } = require('./lib/build-identity.cjs');
  const script = "require('node:fs').writeFileSync('packages/shared/dist/index.js', 'fixture');";
  const result = await runBuildIdentity(root, ['shared'], process.execPath, ['-e', script]);
  assert.equal(result, 0);
  assert.equal(readFileSync(stampPath(root, 'shared'), 'utf8').trim(), head);
});

test('Windows joins a surviving compiler child before a successful shell can stamp the build', { skip }, async (t) => {
  const { root } = fixture(t);
  const { runBuildIdentity, stampPath } = require('./lib/build-identity.cjs');
  const output = join(root, 'packages', 'shared', 'dist');
  writeFileSync(
    join(output, 'background.cjs'),
    [
      "const { writeFileSync } = require('node:fs');",
      "writeFileSync('packages/shared/dist/child-pid', String(process.pid));",
      'setTimeout(() => {}, 15000);',
    ].join('\n'),
  );
  const compiler = join(output, 'compiler.cmd');
  const product = join(output, 'index.js');
  const background = join(output, 'background.cjs');
  const childPid = join(output, 'child-pid');
  writeFileSync(
    compiler,
    [
      '@echo off',
      `echo fixture>"${product}"`,
      `start "" /B "${process.execPath}" "${background}"`,
      'for /L %%i in (1,1,30) do (',
      `  if exist "${childPid}" exit /b 0`,
      `  "${process.execPath}" -e "setTimeout(() => {}, 100)"`,
      ')',
      'exit /b 18',
    ].join('\r\n'),
  );
  const result = await runBuildIdentity(root, ['shared'], process.env.ComSpec || 'cmd.exe', ['/D', '/C', compiler]);
  assert.equal(result, 0);
  assert.equal(existsSync(stampPath(root, 'shared')), false);
  const pid = Number(readFileSync(join(root, 'packages/shared/dist/child-pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test(
  'Windows stamps a build when watched public output also changes its parent directory metadata',
  { skip },
  async (t) => {
    const { root, head } = fixture(t);
    const { runBuildIdentity, stampPath } = require('./lib/build-identity.cjs');
    const script = [
      "const fs = require('node:fs');",
      "fs.writeFileSync('packages/shared/dist/index.js', 'fixture');",
      "fs.writeFileSync('packages/web/public/sw.js', 'generated');",
      "fs.writeFileSync('packages/web/public/worker-fixture.js', 'generated');",
    ].join('\n');
    const result = await runBuildIdentity(root, ['shared'], process.execPath, ['-e', script]);
    assert.equal(result, 0);
    assert.equal(readFileSync(stampPath(root, 'shared'), 'utf8').trim(), head);
  },
);

test('Windows still rejects a transient source in a separately observed public directory', { skip }, async (t) => {
  const { root } = fixture(t);
  const { runBuildIdentity, stampPath } = require('./lib/build-identity.cjs');
  const script = [
    "const fs = require('node:fs');",
    "fs.writeFileSync('packages/shared/dist/index.js', 'fixture');",
    "fs.writeFileSync('packages/web/public/transient-source.txt', 'source');",
    "fs.unlinkSync('packages/web/public/transient-source.txt');",
  ].join('\n');
  const result = await runBuildIdentity(root, ['shared'], process.execPath, ['-e', script]);
  assert.equal(result, 0);
  assert.equal(existsSync(stampPath(root, 'shared')), false);
});

test('Windows reaps the compiler writer after its intermediate launcher has exited', { skip }, async (t) => {
  let releaseWriter;
  t.after(() => releaseWriter?.());
  const { root } = fixture(t);
  const { runBuildIdentity, stampPath } = require('./lib/build-identity.cjs');
  const output = join(root, 'packages', 'shared', 'dist');
  const writer = join(output, 'writer.cjs');
  const launcher = join(output, 'launcher.cmd');
  const compiler = join(output, 'compiler.cmd');
  const pidFile = join(output, 'writer-pid');
  const release = join(output, 'release-writer');
  const stillRunning = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  releaseWriter = async () => {
    if (!existsSync(pidFile)) return;
    writeFileSync(release, '');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    for (let attempt = 0; attempt < 300 && stillRunning(pid); attempt += 1) await delay(20);
  };
  writeFileSync(
    writer,
    [
      "const { existsSync, writeFileSync } = require('node:fs');",
      'writeFileSync(process.argv[2], String(process.pid));',
      'const timer = setInterval(() => { if (existsSync(process.argv[3])) clearInterval(timer); }, 20);',
      'setTimeout(() => clearInterval(timer), 20000).unref();',
    ].join('\n'),
  );
  writeFileSync(
    launcher,
    ['@echo off', `start "" /B "${process.execPath}" "${writer}" "${pidFile}" "${release}"`, 'exit /b 0'].join('\r\n'),
  );
  const cmd = process.env.ComSpec || 'cmd.exe';
  writeFileSync(
    compiler,
    [
      '@echo off',
      `"${cmd}" /D /C "${launcher}"`,
      'if errorlevel 1 exit /b 19',
      'for /L %%i in (1,1,30) do (',
      `  if exist "${pidFile}" (`,
      '    echo fixture>packages/shared/dist/index.js',
      '    exit /b 0',
      '  )',
      `  "${process.execPath}" -e "setTimeout(() => {}, 100)"`,
      ')',
      'exit /b 18',
    ].join('\r\n'),
  );
  assert.equal(await runBuildIdentity(root, ['shared'], cmd, ['/D', '/C', compiler]), 0);
  assert.equal(existsSync(stampPath(root, 'shared')), false, 'a live writer after compiler exit invalidates identity');
  assert.equal(stillRunning(Number(readFileSync(pidFile, 'utf8'))), false, 'the entire owned build tree must stop');
});
