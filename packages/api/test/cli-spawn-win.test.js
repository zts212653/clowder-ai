import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const { resolveCmdShimScript, resolveWindowsShimSpawn, escapeCmdArg, extractBareName, parseShimFile, findSystemNode } =
  await import('../dist/utils/cli-spawn-win.js');

test(
  'resolveCmdShimScript supports %dp0 shims and keeps scanning where results until one resolves',
  { skip: process.platform === 'win32' && 'uses fake where shell script (Unix only)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-'));
    const originalPath = process.env.PATH;
    const fakeBin = join(tempRoot, 'bin');
    const badShimDir = join(tempRoot, 'bad');
    const goodShimDir = join(tempRoot, 'good');
    const commandName = 'fake-cmd-scan';

    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(badShimDir, { recursive: true });
    mkdirSync(join(goodShimDir, 'node_modules', 'pkg'), { recursive: true });

    const badCmd = join(badShimDir, `${commandName}.cmd`);
    const goodCmd = join(goodShimDir, `${commandName}.cmd`);
    const goodScript = join(goodShimDir, 'node_modules', 'pkg', 'cli.js');
    const whereScript = join(fakeBin, 'where');

    writeFileSync(badCmd, '@"%dp0\\missing\\cli.js" %*\n', 'utf8');
    writeFileSync(goodCmd, '@"%dp0\\node_modules\\pkg\\cli.js" %*\n', 'utf8');
    writeFileSync(goodScript, 'console.log("ok");\n', 'utf8');
    writeFileSync(whereScript, `#!/bin/sh\nprintf '%s\n%s\n' '${badCmd}' '${goodCmd}'\n`, 'utf8');
    chmodSync(whereScript, 0o755);

    try {
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;
      const resolved = resolveCmdShimScript(commandName);
      assert.equal(resolved, goodScript);
    } finally {
      process.env.PATH = originalPath;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCmdShimScript ignores the node.exe prelude and resolves the real script target',
  { skip: process.platform === 'win32' && 'uses fake where shell script (Unix only)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-node-prelude-'));
    const originalPath = process.env.PATH;
    const fakeBin = join(tempRoot, 'bin');
    const shimDir = join(tempRoot, 'shim');
    const commandName = 'fake-cmd-node-prelude';

    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(shimDir, 'node_modules', 'pkg'), { recursive: true });

    const cmdPath = join(shimDir, `${commandName}.cmd`);
    const scriptPath = join(shimDir, 'node_modules', 'pkg', 'cli.js');
    const whereScript = join(fakeBin, 'where');

    writeFileSync(
      cmdPath,
      '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n)\r\n',
      'utf8',
    );
    writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');
    writeFileSync(whereScript, `#!/bin/sh\nprintf '%s\n' '${cmdPath}'\n`, 'utf8');
    chmodSync(whereScript, 0o755);

    try {
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;
      const resolved = resolveCmdShimScript(commandName);
      assert.equal(resolved, scriptPath);
    } finally {
      process.env.PATH = originalPath;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCmdShimScript prefers the shim selected by PATH over APPDATA fallback scripts',
  { skip: process.platform === 'win32' && 'uses fake where shell script (Unix only)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-path-first-'));
    const originalPath = process.env.PATH;
    const originalAppData = process.env.APPDATA;
    const fakeBin = join(tempRoot, 'bin');
    const shimDir = join(tempRoot, 'custom-prefix');
    const appDataDir = join(tempRoot, 'appdata');

    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(shimDir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    mkdirSync(join(appDataDir, 'npm', 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });

    const cmdPath = join(shimDir, 'codex.cmd');
    const pathSelectedScript = join(shimDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const appDataFallbackScript = join(appDataDir, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const whereScript = join(fakeBin, 'where');

    writeFileSync(cmdPath, '@"%dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\n', 'utf8');
    writeFileSync(pathSelectedScript, 'console.log("path-selected");\n', 'utf8');
    writeFileSync(appDataFallbackScript, 'console.log("appdata-fallback");\n', 'utf8');
    writeFileSync(whereScript, `#!/bin/sh\nprintf '%s\n' '${cmdPath}'\n`, 'utf8');
    chmodSync(whereScript, 0o755);

    try {
      process.env.APPDATA = appDataDir;
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

      const resolved = resolveCmdShimScript('codex');
      assert.equal(resolved, pathSelectedScript);
    } finally {
      process.env.PATH = originalPath;
      if (originalAppData === undefined) {
        delete process.env.APPDATA;
      } else {
        process.env.APPDATA = originalAppData;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCmdShimScript cache is scoped to PATH and APPDATA for bare commands',
  { skip: process.platform === 'win32' && 'uses fake where shell script (Unix only)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-cache-env-'));
    const originalPath = process.env.PATH;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const fakeBin = join(tempRoot, 'bin');
    const pathShimDir = join(tempRoot, 'path-prefix');
    const fallbackAppData = join(tempRoot, 'fallback-appdata');
    const pathAppData = join(tempRoot, 'path-appdata');

    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(pathShimDir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    mkdirSync(join(fallbackAppData, 'npm', 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    mkdirSync(join(pathAppData, 'npm'), { recursive: true });

    const fallbackScript = join(fallbackAppData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const pathCmd = join(pathShimDir, 'codex.cmd');
    const pathScript = join(pathShimDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const whereScript = join(fakeBin, 'where');

    writeFileSync(fallbackScript, 'console.log("fallback");\n', 'utf8');
    writeFileSync(pathCmd, '@"%dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\n', 'utf8');
    writeFileSync(pathScript, 'console.log("path");\n', 'utf8');
    writeFileSync(whereScript, `#!/bin/sh\nprintf '%s\n' '${pathCmd}'\n`, 'utf8');
    chmodSync(whereScript, 0o755);

    try {
      process.env.PATH = '';
      process.env.APPDATA = fallbackAppData;
      delete process.env.LOCALAPPDATA;
      assert.equal(resolveCmdShimScript('codex'), fallbackScript);

      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;
      process.env.APPDATA = pathAppData;
      delete process.env.LOCALAPPDATA;
      assert.equal(resolveCmdShimScript('codex'), pathScript);
    } finally {
      process.env.PATH = originalPath;
      if (originalAppData === undefined) {
        delete process.env.APPDATA;
      } else {
        process.env.APPDATA = originalAppData;
      }
      if (originalLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCmdShimScript revalidates cached shim targets after upgrades move the entrypoint',
  { skip: process.platform === 'win32' && 'uses fake where shell script (Unix only)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-cache-refresh-'));
    const originalPath = process.env.PATH;
    const fakeBin = join(tempRoot, 'bin');
    const v1Dir = join(tempRoot, 'v1');
    const v2Dir = join(tempRoot, 'v2');
    const commandName = 'fake-cmd-cache-refresh';

    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(v1Dir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(v2Dir, 'node_modules', 'pkg'), { recursive: true });

    const v1Cmd = join(v1Dir, `${commandName}.cmd`);
    const v2Cmd = join(v2Dir, `${commandName}.cmd`);
    const v1Script = join(v1Dir, 'node_modules', 'pkg', 'cli.js');
    const v2Script = join(v2Dir, 'node_modules', 'pkg', 'cli.js');
    const whereScript = join(fakeBin, 'where');

    writeFileSync(v1Cmd, '@"%dp0\\node_modules\\pkg\\cli.js" %*\n', 'utf8');
    writeFileSync(v2Cmd, '@"%dp0\\node_modules\\pkg\\cli.js" %*\n', 'utf8');
    writeFileSync(v1Script, 'console.log("v1");\n', 'utf8');
    writeFileSync(v2Script, 'console.log("v2");\n', 'utf8');
    writeFileSync(whereScript, `#!/bin/sh\nprintf '%s\n' '${v1Cmd}'\n`, 'utf8');
    chmodSync(whereScript, 0o755);

    try {
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

      const initialResolved = resolveCmdShimScript(commandName);
      assert.equal(initialResolved, v1Script);

      rmSync(v1Script, { force: true });
      writeFileSync(whereScript, `#!/bin/sh\nprintf '%s\n' '${v2Cmd}'\n`, 'utf8');
      chmodSync(whereScript, 0o755);

      const refreshedResolved = resolveCmdShimScript(commandName);
      assert.equal(refreshedResolved, v2Script);
    } finally {
      process.env.PATH = originalPath;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('resolveWindowsShimSpawn uses the system Node executable for direct shim launches', () => {
  const shimScript = join(tmpdir(), 'codex-shim-target.js');
  const systemNode = findSystemNode();
  assert.ok(systemNode, 'findSystemNode() must locate a node binary on CI');

  const resolved = resolveWindowsShimSpawn('codex', ['--json'], shimScript);

  assert.deepEqual(resolved, {
    command: systemNode,
    args: [shimScript, '--json'],
  });
});

test('resolveWindowsShimSpawn directly launches native exe shim targets', () => {
  const shimExe = join(tmpdir(), 'claude.exe');

  const resolved = resolveWindowsShimSpawn('claude', ['--print'], shimExe);

  assert.deepEqual(resolved, {
    command: shimExe,
    args: ['--print'],
  });
});

test('resolveCmdShimScript skips sibling node.exe and resolves the actual script (#247)', () => {
  // Portable Node installs place node.exe alongside the .cmd shim.
  // The shim references both %~dp0\node.exe (launcher) and %~dp0\node_modules\...\bin\opencode (script).
  // The parser must skip .exe targets to avoid `node node.exe` (MZ SyntaxError).
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-exe-skip-'));
  const shimDir = join(tempRoot, 'npm');

  mkdirSync(join(shimDir, 'node_modules', 'opencode-ai', 'bin'), { recursive: true });

  const cmdPath = join(shimDir, 'opencode.cmd');
  const fakeNodeExe = join(shimDir, 'node.exe');
  const scriptPath = join(shimDir, 'node_modules', 'opencode-ai', 'bin', 'opencode');

  // Realistic portable-install shim content (node.exe prelude appears BEFORE the script target)
  writeFileSync(
    cmdPath,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      '',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      ')',
      '',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*',
    ].join('\r\n'),
    'utf8',
  );
  // Create BOTH node.exe and the script — the parser must pick the script, not node.exe
  writeFileSync(fakeNodeExe, 'MZ fake exe', 'utf8');
  writeFileSync(scriptPath, '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');

  try {
    // Use Strategy 0 (full .cmd path) to bypass `where` — works on all platforms
    const resolved = resolveCmdShimScript(cmdPath);
    assert.equal(resolved, scriptPath, 'must resolve to the script, not node.exe');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('escapeCmdArg passes through simple arguments unchanged', () => {
  assert.equal(escapeCmdArg('hello'), 'hello');
  assert.equal(escapeCmdArg('simple-arg'), 'simple-arg');
});

test('escapeCmdArg wraps arguments containing spaces in double quotes', () => {
  assert.equal(escapeCmdArg('hello world'), '"hello world"');
  assert.equal(escapeCmdArg('C:\\Program Files\\app'), '"C:\\Program Files\\app"');
});

test('escapeCmdArg escapes internal double quotes', () => {
  assert.equal(escapeCmdArg('say "hi"'), '"say \\"hi\\""');
});

test('escapeCmdArg doubles backslashes preceding internal quotes per MSVC CRT rules', () => {
  // foo\"bar → foo has 0 bs before ", but the literal string 'foo\\"bar' has 1 bs before "
  // Input JS string 'foo\\"bar' = foo\"bar (1 backslash then quote then bar)
  // CRT: 1 backslash before " → doubled to 2, then \" → foo\\\"bar
  assert.equal(escapeCmdArg('foo\\"bar'), '"foo\\\\\\"bar"');
  // Input: 'foo\\\\"bar' = foo\\"bar (2 backslashes then quote then bar)
  // CRT: 2 backslashes before " → doubled to 4, then \" → foo\\\\\"bar
  assert.equal(escapeCmdArg('foo\\\\"bar'), '"foo\\\\\\\\\\"bar"');
});

test('escapeCmdArg doubles trailing backslashes to prevent closing quote escape', () => {
  assert.equal(escapeCmdArg('arg\\'), '"arg\\\\"');
  assert.equal(escapeCmdArg('path with spaces\\'), '"path with spaces\\\\"');
  assert.equal(escapeCmdArg('trail\\\\'), '"trail\\\\\\\\"');
});

test('escapeCmdArg doubles percent signs to prevent env-var expansion', () => {
  assert.equal(escapeCmdArg('%PATH%'), '"%%PATH%%"');
});

test('escapeCmdArg caret-escapes cmd.exe metacharacters', () => {
  assert.equal(escapeCmdArg('a&b'), '"a^&b"');
  assert.equal(escapeCmdArg('a|b'), '"a^|b"');
  assert.equal(escapeCmdArg('a>b'), '"a^>b"');
  assert.equal(escapeCmdArg('a<b'), '"a^<b"');
  assert.equal(escapeCmdArg('a^b'), '"a^^b"');
  assert.equal(escapeCmdArg('a!b'), '"a^!b"');
  assert.equal(escapeCmdArg('a(b)c'), '"a^(b^)c"');
  assert.equal(escapeCmdArg('(group)'), '"^(group^)"');
});

// --- extractBareName tests ---

test('extractBareName strips .cmd extension from full path', () => {
  assert.equal(extractBareName('C:\\Users\\Admin\\bin\\claude.cmd'), 'claude');
});

test('extractBareName strips .exe and .bat extensions case-insensitively', () => {
  assert.equal(extractBareName('C:\\tools\\node.EXE'), 'node');
  assert.equal(extractBareName('/usr/local/bin/script.BAT'), 'script');
});

test('extractBareName returns bare name unchanged', () => {
  assert.equal(extractBareName('claude'), 'claude');
  assert.equal(extractBareName('codex'), 'codex');
});

test('extractBareName handles forward-slash paths', () => {
  assert.equal(extractBareName('C:/home/user/claude.cmd'), 'claude');
});

// --- parseShimFile tests ---

test('parseShimFile extracts script path from %dp0 shim', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-'));
  mkdirSync(join(tempRoot, 'node_modules', 'pkg'), { recursive: true });

  const cmdPath = join(tempRoot, 'test.cmd');
  const scriptPath = join(tempRoot, 'node_modules', 'pkg', 'cli.js');

  writeFileSync(cmdPath, '@"%dp0\\node_modules\\pkg\\cli.js" %*\n', 'utf8');
  writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), scriptPath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile keeps a batch launcher’s literal script argument ahead of the runtime executable', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'cli-launch-script-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const file = join(bin, 'launch.cmd');
  const script = join(bin, 'run.mjs');
  writeFileSync(script, '');
  writeFileSync(join(bin, 'runtime.exe'), '');
  writeFileSync(file, '@echo off\r\nset "APP=run.mjs"\r\n"%~dp0runtime.exe" "%~dp0%app%" %*\r\n');
  assert.equal(parseShimFile(file), script);
  mkdirSync(join(bin, 'app'));
  writeFileSync(file, 'set ROOT=%~dp0app\r\n"%~dp0runtime.exe" %*\r\n');
  assert.equal(parseShimFile(file), join(bin, 'runtime.exe'));
});

test('batch resolution follows forwarded arguments instead of a helper referenced by setup or a file check', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cli forward-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'bin'));
  const cli = join(root, 'bin', 'client.exe');
  writeFileSync(cli, '');
  writeFileSync(join(root, 'helper.exe'), '');
  writeFileSync(join(root, 'prepare.js'), '');
  writeFileSync(join(root, 'client'), '#!/bin/sh\n');
  for (const extension of ['bat', 'cmd']) {
    const shim = join(root, `client.${extension}`);
    const steps = [
      '@echo off',
      'rem "%~dp0helper.exe" %*',
      'if exist "%~dp0helper.exe" goto ready',
      ...(extension === 'cmd' ? ['node "%~dp0prepare.js"'] : []),
      ':ready',
      'set "BASE=%~dp0bin"',
      'set "TARGET=%BASE%\\client.exe"',
    ];
    writeFileSync(shim, [...steps, '"%TARGET%" %*'].join('\r\n'));
    assert.equal(parseShimFile(shim), cli);
    writeFileSync(shim, [...steps, 'call "%~dp0missing.exe" %*'].join('\r\n'));
    assert.equal(parseShimFile(shim), null);
  }
});

test('Windows launchers keep the actual script after a local root variable or a change of directory', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'cli local root-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const file = join(bin, 'launch.cmd');
  const script = join(bin, 'app', 'start.cjs');
  mkdirSync(join(bin, 'app'));
  writeFileSync(script, '');
  writeFileSync(join(bin, 'runtime.exe'), '');
  for (const invocation of [
    'set "BIN=%~dp0"\r\n"%~dp0runtime.exe" "%bin%app\\start.cjs" %*',
    'set "BASE=%~dp0app"\r\nset "MAIN=%BASE%\\start.cjs"\r\n"%~dp0runtime.exe" "%MAIN%" %*',
    'cd /d "%~dp0"\r\n"%~dp0runtime.exe" ".\\app\\start.cjs" %*',
    '@pushd "%~dp0" && node app\\start.cjs %*',
    '@cd /d "%~dp0app" && node ".\\start.cjs" %*',
    'set "APP=app\\start.cjs"\r\n"%~dp0runtime.exe" "%~dp0%APP%" %*',
  ]) {
    writeFileSync(file, invocation);
    assert.equal(parseShimFile(file), script);
  }
});

test('Windows shims keep fixed arguments before the caller arguments for scripts and executables', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'cli launch flags-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const entry = join(bin, 'client.mjs');
  writeFileSync(entry, '');
  const native = join(bin, 'client.exe');
  writeFileSync(native, '');
  const flags = '--launcher-mode "two words" --profile=local %*';
  const args = ['--launcher-mode', 'two words', '--profile=local', 'models', '-v'];
  for (const [name, command] of [
    ['direct.cmd', '@node "%~dp0client.mjs"'],
    ['relative.bat', '@pushd "%~dp0" && node client.mjs'],
    ['native.bat', '@set "PROGRAM=%~dp0client.exe"\r\n"%PROGRAM%"'],
  ]) {
    const shim = join(bin, name);
    writeFileSync(shim, `${command} ${flags}`);
    const expected = name === 'native.bat' ? args : [entry, ...args];
    assert.deepEqual(resolveWindowsShimSpawn(shim, ['models', '-v'])?.args, expected, name);
    assert.deepEqual(resolveWindowsShimSpawn(shim, ['--version'])?.args, [...expected.slice(0, -2), '--version'], name);
  }
});

test('parseShimFile extracts script path from %~dp0 shim', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-tilde-'));
  mkdirSync(join(tempRoot, 'node_modules', 'pkg'), { recursive: true });

  const cmdPath = join(tempRoot, 'test.cmd');
  const scriptPath = join(tempRoot, 'node_modules', 'pkg', 'cli.js');

  writeFileSync(
    cmdPath,
    '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\pkg\\cli.js" %*\r\n)\r\n',
    'utf8',
  );
  writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), scriptPath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile returns null for non-existent file', () => {
  assert.equal(parseShimFile(join(tmpdir(), 'nonexistent-1234.cmd')), null);
});

test('parseShimFile returns null when referenced script does not exist', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-missing-'));
  const cmdPath = join(tempRoot, 'test.cmd');

  writeFileSync(cmdPath, '@"%dp0\\node_modules\\pkg\\missing.js" %*\n', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), null);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile extracts script path from %dp0% shim (modern npm 10+ format)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-dp0pct-'));
  mkdirSync(join(tempRoot, 'node_modules', 'pkg'), { recursive: true });

  const cmdPath = join(tempRoot, 'test.cmd');
  const scriptPath = join(tempRoot, 'node_modules', 'pkg', 'cli.js');

  writeFileSync(cmdPath, 'SET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n', 'utf8');
  writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), scriptPath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile resolves extensionless entrypoints when no .js match exists', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-noext-'));
  mkdirSync(join(tempRoot, 'node_modules', 'opencode-ai', 'bin'), { recursive: true });

  const cmdPath = join(tempRoot, 'opencode.cmd');
  const scriptPath = join(tempRoot, 'node_modules', 'opencode-ai', 'bin', 'opencode');

  writeFileSync(cmdPath, '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n', 'utf8');
  writeFileSync(scriptPath, '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), scriptPath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile resolves native exe entrypoints when the shim directly launches a CLI binary', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-native-exe-'));
  mkdirSync(join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });

  const cmdPath = join(tempRoot, 'claude.cmd');
  const exePath = join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');

  writeFileSync(cmdPath, '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n', 'utf8');
  writeFileSync(exePath, 'MZ fake native exe', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), exePath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile prefers .js match over extensionless when both exist', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-parse-prefer-js-'));
  mkdirSync(join(tempRoot, 'node_modules', 'pkg', 'bin'), { recursive: true });

  const cmdPath = join(tempRoot, 'test.cmd');
  const jsScript = join(tempRoot, 'node_modules', 'pkg', 'bin', 'cli.js');
  const noextScript = join(tempRoot, 'node_modules', 'pkg', 'bin', 'cli');

  // Shim references the .js version
  writeFileSync(cmdPath, '"%dp0%\\node_modules\\pkg\\bin\\cli.js" %*\r\n', 'utf8');
  writeFileSync(jsScript, 'console.log("js");\n', 'utf8');
  writeFileSync(noextScript, 'console.log("noext");\n', 'utf8');

  try {
    assert.equal(parseShimFile(cmdPath), jsScript);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile resolves absolute %APPDATA% paths in .cmd shims (#284)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-appdata-shim-'));
  const originalAppData = process.env.APPDATA;
  const fakeAppData = join(tempRoot, 'appdata');

  mkdirSync(join(fakeAppData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code'), { recursive: true });

  const cmdPath = join(tempRoot, 'claude.cmd');
  const scriptPath = join(fakeAppData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');

  writeFileSync(
    cmdPath,
    '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%APPDATA%\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n) ELSE (\r\n  node "%APPDATA%\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n)\r\n',
    'utf8',
  );
  writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

  try {
    process.env.APPDATA = fakeAppData;
    const resolved = parseShimFile(cmdPath);
    assert.equal(resolved, scriptPath);
  } finally {
    if (originalAppData === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalAppData;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile prefers relative %dp0 paths over absolute %APPDATA% paths', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-prefer-rel-'));
  const originalAppData = process.env.APPDATA;
  const fakeAppData = join(tempRoot, 'appdata');

  mkdirSync(join(tempRoot, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(fakeAppData, 'npm', 'node_modules', 'pkg'), { recursive: true });

  const cmdPath = join(tempRoot, 'test.cmd');
  const relScript = join(tempRoot, 'node_modules', 'pkg', 'cli.js');
  const absScript = join(fakeAppData, 'npm', 'node_modules', 'pkg', 'cli.js');

  writeFileSync(
    cmdPath,
    '@"%dp0\\node_modules\\pkg\\cli.js" "%APPDATA%\\npm\\node_modules\\pkg\\cli.js" %*\r\n',
    'utf8',
  );
  writeFileSync(relScript, 'console.log("rel");\n', 'utf8');
  writeFileSync(absScript, 'console.log("abs");\n', 'utf8');

  try {
    process.env.APPDATA = fakeAppData;
    const resolved = parseShimFile(cmdPath);
    assert.equal(resolved, relScript, 'relative path should be preferred over absolute');
  } finally {
    if (originalAppData === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalAppData;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile resolves native .exe entrypoints when no .js or extensionless match (#234)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-exe-target-'));
  mkdirSync(join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });

  const cmdPath = join(tempRoot, 'claude.cmd');
  const exePath = join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');

  writeFileSync(
    cmdPath,
    '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n)\r\n',
    'utf8',
  );
  writeFileSync(exePath, 'MZ fake exe', 'utf8');

  try {
    const resolved = parseShimFile(cmdPath);
    assert.equal(resolved, exePath, 'must resolve to claude.exe, not node.exe');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('parseShimFile skips sibling node.exe and resolves claude.exe in native .exe pass (#247 regression)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-exe-node-sibling-'));
  mkdirSync(join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });

  const cmdPath = join(tempRoot, 'claude.cmd');
  const fakeNodeExe = join(tempRoot, 'node.exe');
  const claudeExe = join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');

  writeFileSync(
    cmdPath,
    [
      '@ECHO off',
      'SETLOCAL',
      'SET dp0=%~dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  "%dp0%\\node.exe" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
      ') ELSE (',
      '  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
      ')',
    ].join('\r\n'),
    'utf8',
  );
  writeFileSync(fakeNodeExe, 'MZ fake node', 'utf8');
  writeFileSync(claudeExe, 'MZ fake claude', 'utf8');

  try {
    const resolved = parseShimFile(cmdPath);
    assert.equal(resolved, claudeExe, 'must resolve to claude.exe, not node.exe');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('resolveWindowsShimSpawn spawns native .exe directly instead of via node (#234)', () => {
  const exePath = join(tmpdir(), 'claude-shim-exe-test.exe');

  const resolved = resolveWindowsShimSpawn('claude', ['--json', '-p', 'hello'], exePath);

  assert.deepEqual(resolved, {
    command: exePath,
    args: ['--json', '-p', 'hello'],
  });
});

// --- resolveCmdShimScript full-path tests ---

test('resolveCmdShimScript resolves full .cmd path directly without where fallback', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-fullpath-'));
  mkdirSync(join(tempRoot, 'node_modules', 'pkg'), { recursive: true });

  const cmdPath = join(tempRoot, 'test-fullpath.cmd');
  const scriptPath = join(tempRoot, 'node_modules', 'pkg', 'cli.js');

  writeFileSync(cmdPath, '@"%dp0\\node_modules\\pkg\\cli.js" %*\n', 'utf8');
  writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

  try {
    const resolved = resolveCmdShimScript(cmdPath);
    assert.equal(resolved, scriptPath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test(
  'resolveCmdShimScript with full path does NOT fall back to where when parsing fails',
  { skip: process.platform === 'win32' && 'uses fake where shell script (Unix only)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-no-fallback-'));
    const originalPath = process.env.PATH;
    const fakeBin = join(tempRoot, 'bin');
    const shimDir = join(tempRoot, 'shim');
    const whereDir = join(tempRoot, 'where-target');

    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(join(whereDir, 'node_modules', 'pkg'), { recursive: true });

    const badCmdPath = join(shimDir, 'test-no-fallback.cmd');
    const whereCmd = join(whereDir, 'test-no-fallback.cmd');
    const whereScript = join(whereDir, 'node_modules', 'pkg', 'cli.js');
    const fakeWhere = join(fakeBin, 'where');

    // Full-path .cmd points to missing script → parsing should fail
    writeFileSync(badCmdPath, '@"%dp0\\missing\\cli.js" %*\n', 'utf8');
    // where would find a different .cmd that resolves successfully
    writeFileSync(whereCmd, '@"%dp0\\node_modules\\pkg\\cli.js" %*\n', 'utf8');
    writeFileSync(whereScript, 'console.log("where-found");\n', 'utf8');
    writeFileSync(fakeWhere, `#!/bin/sh\nprintf '%s\n' '${whereCmd}'\n`, 'utf8');
    chmodSync(fakeWhere, 0o755);

    try {
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;
      // Pass the full path — should NOT fall back to bare name `where` search
      const resolved = resolveCmdShimScript(badCmdPath);
      assert.equal(resolved, null, 'full-path failure must NOT fall back to where');
    } finally {
      process.env.PATH = originalPath;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('resolveCmdShimScript with full .exe path does NOT fall back to APPDATA known paths', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cli-spawn-win-exe-no-appdata-'));
  const originalAppData = process.env.APPDATA;
  const appDataDir = join(tempRoot, 'appdata');

  mkdirSync(join(appDataDir, 'npm', 'node_modules', '@anthropic-ai', 'claude-code'), {
    recursive: true,
  });

  const appDataScript = join(appDataDir, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  writeFileSync(appDataScript, 'console.log("appdata");\n', 'utf8');

  try {
    process.env.APPDATA = appDataDir;
    // Full .exe path — should NOT be remapped to APPDATA install
    const resolved = resolveCmdShimScript(join(tempRoot, 'bin', 'claude.exe'));
    assert.equal(resolved, null, 'full .exe path must NOT fall back to APPDATA');
  } finally {
    if (originalAppData === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalAppData;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
