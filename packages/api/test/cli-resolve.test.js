import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

const {
  resolveCliCommand,
  resolveCliCommandOrBare,
  formatCliVersionIncompatibleError,
  formatCliNotFoundError,
  getCliResolutionDiagnostics,
  invalidateCliCommand,
  parseWindowsRegistryPathQuery,
  readWindowsRegistryPath,
  selectWindowsPathEntry,
} = await import('../dist/utils/cli-resolve.js');

// --- formatCliNotFoundError ---

test('formatCliNotFoundError returns install hint for known CLI', () => {
  const msg = formatCliNotFoundError('codex');
  assert.match(msg, /codex CLI 未找到/);
  assert.match(msg, /npm install -g @openai\/codex/);
});

test('formatCliNotFoundError returns native installer hint for agy', () => {
  const msg = formatCliNotFoundError('agy', 'linux');
  assert.match(msg, /agy CLI 未找到/);
  assert.match(msg, /https:\/\/antigravity\.google\/cli\/install\.sh/);
});

test('formatCliNotFoundError points opencode users at the npm package that installs the opencode binary', () => {
  const msg = formatCliNotFoundError('opencode');
  assert.match(msg, /opencode CLI 未找到/);
  assert.match(msg, /npm install -g opencode-ai/);
  assert.doesNotMatch(msg, /npm install -g opencode`/);
});

test('formatCliNotFoundError returns Windows installer hint for agy on win32', () => {
  const msg = formatCliNotFoundError('agy', 'win32');
  assert.match(msg, /agy CLI 未找到/);
  assert.match(msg, /install\.cmd/);
  assert.doesNotMatch(msg, /install\.sh/);
});

test('formatCliNotFoundError returns generic hint for unknown CLI', () => {
  const msg = formatCliNotFoundError('unknown-tool');
  assert.match(msg, /unknown-tool CLI 未找到/);
  assert.match(msg, /install the "unknown-tool" CLI/);
});

test('formatCliNotFoundError points Kimi users at official Kimi Code installer', () => {
  const msg = formatCliNotFoundError('kimi');
  assert.match(msg, /kimi CLI 未找到/);
  if (process.platform === 'win32') {
    assert.match(msg, /code\.kimi\.com\/kimi-code\/install\.ps1/);
  } else {
    assert.match(msg, /code\.kimi\.com\/kimi-code\/install\.sh/);
  }
});

// --- resolveCliCommandOrBare ---

test('resolveCliCommandOrBare returns bare name when CLI not found', () => {
  const result = resolveCliCommandOrBare('nonexistent-cli-tool-xyz-12345');
  assert.equal(result, 'nonexistent-cli-tool-xyz-12345');
});

// --- resolveCliCommand returns null for missing CLI ---

test('resolveCliCommand returns null for non-existent CLI', () => {
  const result = resolveCliCommand('nonexistent-cli-tool-abc-99999');
  assert.equal(result, null);
});

test('selectWindowsPathEntry prefers .exe over extensionless hits from the same directory', () => {
  const selected = selectWindowsPathEntry(['C:\\Users\\me\\bin\\codex', 'C:\\Users\\me\\bin\\codex.exe']);
  assert.equal(selected, 'C:\\Users\\me\\bin\\codex.exe');
});

test('selectWindowsPathEntry preserves an earlier PATH wrapper over a later .exe in another directory', () => {
  const selected = selectWindowsPathEntry(['C:\\Users\\me\\bin\\codex.bat', 'C:\\Program Files\\Codex\\codex.exe']);
  assert.equal(selected, 'C:\\Users\\me\\bin\\codex.bat');
});

test(
  'resolveCliCommand prefers .exe over extensionless Windows PATH hits',
  { skip: process.platform !== 'win32' && 'Windows-only (.exe PATH preference)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-exe-prefer-'));
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir, { recursive: true });

    const cmdName = `fake-cliresolve-exe-prefer-${process.pid}-${Date.now()}`;
    const extensionless = join(binDir, cmdName);
    const exePath = join(binDir, `${cmdName}.exe`);
    writeFileSync(extensionless, 'ELF fake linux binary', 'utf8');
    writeFileSync(exePath, 'MZ fake windows binary', 'utf8');

    const originalPath = process.env.PATH;
    const originalPathMixed = process.env.Path;
    try {
      process.env.PATH = `${binDir};${originalPath ?? ''}`;
      process.env.Path = `${binDir};${originalPathMixed ?? originalPath ?? ''}`;
      invalidateCliCommand(cmdName);

      const result = resolveCliCommand(cmdName);
      assert.equal(result?.toLowerCase(), exePath.toLowerCase(), 'Windows resolver must prefer the native .exe over extensionless PATH hits');
    } finally {
      invalidateCliCommand(cmdName);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalPathMixed === undefined) delete process.env.Path;
      else process.env.Path = originalPathMixed;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

// --- Windows APPDATA fallback ---

test(
  'resolveCliCommand finds CLI in APPDATA/npm when not in PATH (Windows)',
  { skip: process.platform !== 'win32' && 'Windows-only (APPDATA npm fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-appdata-'));
    const npmDir = join(tempRoot, 'npm');
    mkdirSync(npmDir, { recursive: true });

    // Use a unique command name that won't exist in PATH
    const cmdName = 'fake-cliresolve-test-appdata';
    const fakeCmd = join(npmDir, `${cmdName}.cmd`);
    writeFileSync(fakeCmd, '@echo off\n', 'utf8');

    const originalAppData = process.env.APPDATA;
    try {
      process.env.APPDATA = tempRoot;
      const result = resolveCliCommand(cmdName);
      assert.equal(result, fakeCmd, 'should find .cmd in APPDATA/npm');
    } finally {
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
  'resolveCliCommand finds CLI in LOCALAPPDATA/npm when APPDATA has no match (Windows)',
  { skip: process.platform !== 'win32' && 'Windows-only (LOCALAPPDATA npm fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-localappdata-'));
    const emptyAppData = join(tempRoot, 'roaming');
    const localNpmDir = join(tempRoot, 'local', 'npm');
    mkdirSync(emptyAppData, { recursive: true });
    mkdirSync(localNpmDir, { recursive: true });

    const cmdName = 'fake-cliresolve-test-localappdata';
    const fakeCmd = join(localNpmDir, `${cmdName}.cmd`);
    writeFileSync(fakeCmd, '@echo off\n', 'utf8');

    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    try {
      process.env.APPDATA = emptyAppData;
      process.env.LOCALAPPDATA = join(tempRoot, 'local');
      const result = resolveCliCommand(cmdName);
      assert.equal(result, fakeCmd, 'should find .cmd in LOCALAPPDATA/npm');
    } finally {
      if (originalAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = originalAppData;
      if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = originalLocalAppData;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand finds agy in LOCALAPPDATA/agy/bin on Windows',
  { skip: process.platform !== 'win32' && 'Windows-only (AGY native binary fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-agy-localappdata-'));
    const agyDir = join(tempRoot, 'local', 'agy', 'bin');
    mkdirSync(agyDir, { recursive: true });

    const fakeAgy = join(agyDir, 'agy.exe');
    writeFileSync(fakeAgy, 'MZ', 'utf8');

    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    try {
      process.env.APPDATA = join(tempRoot, 'roaming');
      process.env.LOCALAPPDATA = join(tempRoot, 'local');
      invalidateCliCommand('agy');
      const result = resolveCliCommand('agy', { skipPathProbe: true });
      assert.equal(result, fakeAgy, 'should find official Windows AGY native binary path');
    } finally {
      invalidateCliCommand('agy');
      if (originalAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = originalAppData;
      if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = originalLocalAppData;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand finds codeagent in ProgramFiles/CodeAgentCLI when it is not on PATH',
  { skip: process.platform !== 'win32' && 'Windows-only (CodeAgentCLI ProgramFiles fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-codeagent-pf-'));
    const installDir = join(tempRoot, 'Program Files', 'CodeAgentCLI');
    mkdirSync(installDir, { recursive: true });
    const fakeBat = join(installDir, 'codeagent.bat');
    writeFileSync(fakeBat, '@echo off\r\n', 'utf8');
    const originalProgramFiles = process.env.ProgramFiles;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    try {
      process.env.ProgramFiles = join(tempRoot, 'Program Files');
      process.env.APPDATA = join(tempRoot, 'roaming');
      process.env.LOCALAPPDATA = join(tempRoot, 'local');
      invalidateCliCommand('codeagent');
      const result = resolveCliCommand('codeagent', { skipPathProbe: true });
      assert.equal(result, fakeBat, 'should find codeagent.bat in ProgramFiles/CodeAgentCLI');
    } finally {
      invalidateCliCommand('codeagent');
      for (const [key, value] of [
        ['ProgramFiles', originalProgramFiles],
        ['APPDATA', originalAppData],
        ['LOCALAPPDATA', originalLocalAppData],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand finds per-user codeagent in LOCALAPPDATA/Programs/CodeAgentCLI',
  { skip: process.platform !== 'win32' && 'Windows-only (CodeAgentCLI per-user fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-codeagent-local-'));
    const installDir = join(tempRoot, 'local', 'Programs', 'CodeAgentCLI');
    mkdirSync(installDir, { recursive: true });
    const fakeBat = join(installDir, 'codeagent.bat');
    writeFileSync(fakeBat, '@echo off\r\n', 'utf8');
    const originalProgramFiles = process.env.ProgramFiles;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    try {
      process.env.ProgramFiles = join(tempRoot, 'Program Files');
      process.env.APPDATA = join(tempRoot, 'roaming');
      process.env.LOCALAPPDATA = join(tempRoot, 'local');
      invalidateCliCommand('codeagent');
      const result = resolveCliCommand('codeagent', { skipPathProbe: true });
      assert.equal(result, fakeBat, 'should find codeagent.bat in LOCALAPPDATA/Programs/CodeAgentCLI');
    } finally {
      invalidateCliCommand('codeagent');
      for (const [key, value] of [
        ['ProgramFiles', originalProgramFiles],
        ['APPDATA', originalAppData],
        ['LOCALAPPDATA', originalLocalAppData],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand records attempted fallback paths and warns once when codeagent is missing',
  { skip: process.platform !== 'win32' && 'Windows-only (CodeAgentCLI diagnostics)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-codeagent-diag-'));
    const originalProgramFiles = process.env.ProgramFiles;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      process.env.ProgramFiles = join(tempRoot, 'Program Files');
      process.env.APPDATA = join(tempRoot, 'roaming');
      process.env.LOCALAPPDATA = join(tempRoot, 'local');
      invalidateCliCommand('codeagent');
      assert.equal(resolveCliCommand('codeagent', { skipPathProbe: true }), null);
      const diagnostics = getCliResolutionDiagnostics('codeagent');
      assert.equal(diagnostics.found, null);
      assert.ok(
        diagnostics.attempted.includes(join(tempRoot, 'Program Files', 'CodeAgentCLI', 'codeagent.cmd')),
        'attempted list should contain ProgramFiles CodeAgentCLI .cmd candidate',
      );
      assert.ok(
        diagnostics.attempted.includes(join(tempRoot, 'local', 'Programs', 'CodeAgentCLI', 'codeagent.bat')),
        'attempted list should contain per-user CodeAgentCLI .bat candidate',
      );
      assert.equal(warnings.length, 1, 'missing command logs one structured warning');
      assert.match(warnings[0], /cli_resolution_failed/);
      assert.match(warnings[0], /codeagent\.bat/);
      // Missing == not-found copy mentions installed-but-not-on-PATH / metadata cases.
      assert.match(formatCliNotFoundError('codeagent'), /未在 PATH 或 CodeAgentCLI 安装目录/);
      assert.match(formatCliNotFoundError('codeagent'), /已安装但不在 PATH/);
      assert.match(formatCliVersionIncompatibleError('codeagent', 'schema v1'), /已安装，但版本或元数据不兼容/);
      // A second failure in the same process is not spammed.
      invalidateCliCommand('codeagent');
      assert.equal(resolveCliCommand('codeagent', { skipPathProbe: true }), null);
      assert.equal(warnings.length, 1);
    } finally {
      console.warn = originalWarn;
      invalidateCliCommand('codeagent');
      for (const [key, value] of [
        ['ProgramFiles', originalProgramFiles],
        ['APPDATA', originalAppData],
        ['LOCALAPPDATA', originalLocalAppData],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

// --- Unix HOME fallback ---

test(
  'resolveCliCommand finds CLI in HOME/.local/bin (Unix)',
  { skip: process.platform === 'win32' && 'Unix-only (HOME fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-home-'));
    const localBin = join(tempRoot, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });

    const cmdName = 'fake-cliresolve-test-unix-home';
    const fakeBin = join(localBin, cmdName);
    writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    try {
      process.env.HOME = tempRoot;
      const result = resolveCliCommand(cmdName);
      assert.equal(result, fakeBin, 'should find binary in HOME/.local/bin');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

// --- #894: skipPathProbe skips PATH and goes straight to fallback dirs ---

test(
  'resolveCliCommand with skipPathProbe finds CLI in fallback dir without PATH probe (#894)',
  { skip: process.platform === 'win32' && 'Unix-only (HOME fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-skipprobe-'));
    const localBin = join(tempRoot, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });

    // Use a unique name that definitely won't be on PATH
    const cmdName = 'fake-skipprobe-test-tool-894';
    const fakeBin = join(localBin, cmdName);
    writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    try {
      process.env.HOME = tempRoot;
      // Clear any cached result first
      invalidateCliCommand(cmdName);

      const result = resolveCliCommand(cmdName, { skipPathProbe: true });
      assert.equal(result, fakeBin, 'should find binary in fallback dir even with skipPathProbe');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('resolveCliCommand with skipPathProbe returns null when not in fallback dirs', () => {
  const cmdName = 'nonexistent-skipprobe-xyz-894';
  invalidateCliCommand(cmdName);
  const result = resolveCliCommand(cmdName, { skipPathProbe: true });
  assert.equal(result, null, 'should return null for truly missing CLI');
});

// --- F173 Phase D AC-D1/D2: cache invalidation on stale entry ---

test(
  'resolveCliCommand auto-invalidates cached path that no longer exists (AC-D1)',
  { skip: process.platform === 'win32' && 'Unix-only fixture (HOME fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-invalidate-'));
    const localBin = join(tempRoot, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });

    // Use distinct command name per run to avoid cache pollution from earlier tests
    const cmdName = `fake-stale-cli-${process.pid}-${Date.now()}`;
    const fakeBin = join(localBin, cmdName);
    writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    try {
      process.env.HOME = tempRoot;
      const first = resolveCliCommand(cmdName);
      assert.equal(first, fakeBin, 'first resolve should populate cache');

      // Simulate binary deletion (uninstall / symlink rebuild that moved target)
      rmSync(fakeBin);

      // Without auto-invalidation this returns the stale path → caller would
      // spawn ENOENT forever until process restart.
      const second = resolveCliCommand(cmdName);
      assert.equal(second, null, 'second resolve must drop stale cache and return null');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'invalidateCliCommand accepts resolved absolute path (砚砚 P1: cli-spawn ENOENT site only has the resolved path)',
  { skip: process.platform === 'win32' && 'Unix-only fixture (HOME fallback)' },
  () => {
    // Two HOMEs: first probe finds binary at tempRootA, then we switch HOME to
    // tempRootB (empty) and call invalidate by the absolute path from tempRootA.
    // Binary at tempRootA is NOT deleted, so existsSync auto-invalidation can't
    // mask a buggy invalidate-by-path: cache hit would still return the stale path.
    const tempRootA = mkdtempSync(join(tmpdir(), 'cli-resolve-by-path-A-'));
    const tempRootB = mkdtempSync(join(tmpdir(), 'cli-resolve-by-path-B-'));
    const localBinA = join(tempRootA, '.local', 'bin');
    mkdirSync(localBinA, { recursive: true });

    const cmdName = `fake-bypath-cli-${process.pid}-${Date.now()}`;
    const fakeBinA = join(localBinA, cmdName);
    writeFileSync(fakeBinA, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    try {
      process.env.HOME = tempRootA;
      assert.equal(resolveCliCommand(cmdName), fakeBinA, 'first resolve caches key=cmdName value=fakeBinA');

      // Switch HOME so re-probe would return null. Binary at tempRootA stays,
      // so existsSync(fakeBinA) on cache hit returns TRUE → cached value still
      // valid from the cache's POV. Only an actual cache delete drops it.
      process.env.HOME = tempRootB;

      // cli-spawn ENOENT site calls invalidateCliCommand(options.command) where
      // options.command is the resolved absolute path (cli-resolve cache value),
      // not the bare command name (cache key). Buggy invalidate-by-key-only would
      // silently no-op here, leaving cache stale.
      invalidateCliCommand(fakeBinA);

      assert.equal(
        resolveCliCommand(cmdName),
        null,
        'after invalidate-by-path, cache is dropped → re-probes in tempRootB → null',
      );
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(tempRootA, { recursive: true, force: true });
      rmSync(tempRootB, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand re-resolves after invalidateCliCommand even when cache was valid (AC-D1 explicit signal)',
  { skip: process.platform === 'win32' && 'Unix-only fixture (HOME fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-explicit-invalidate-'));
    const oldBin = join(tempRoot, '.local', 'bin');
    const newBin = join(tempRoot, '.claude', 'bin');
    mkdirSync(oldBin, { recursive: true });
    mkdirSync(newBin, { recursive: true });

    const cmdName = `fake-rebuild-cli-${process.pid}-${Date.now()}`;
    const oldPath = join(oldBin, cmdName);
    const newPath = join(newBin, cmdName);
    writeFileSync(oldPath, '#!/bin/sh\necho v1\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    try {
      process.env.HOME = tempRoot;
      assert.equal(resolveCliCommand(cmdName), oldPath, 'first resolve picks .local/bin');

      // Rebuild moves binary to a different probe directory (simulates an
      // installer migration). Without explicit invalidate, cache still serves
      // the old path even though .claude/bin would be the new truth.
      rmSync(oldPath);
      writeFileSync(newPath, '#!/bin/sh\necho v2\n', { mode: 0o755 });

      invalidateCliCommand(cmdName);
      assert.equal(resolveCliCommand(cmdName), newPath, 'after invalidate, fallback search picks .claude/bin');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

// --- #1173: Kimi Code official installer layout ---

test(
  'resolveCliCommand finds official Kimi Code binary in HOME/.kimi-code/bin (Unix)',
  { skip: process.platform === 'win32' && 'Unix-only (Kimi Code fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-kimi-code-'));
    const officialBin = join(tempRoot, '.kimi-code', 'bin');
    mkdirSync(officialBin, { recursive: true });

    const officialKimi = join(officialBin, 'kimi');
    writeFileSync(officialKimi, '#!/bin/sh\necho official\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    const originalPath = process.env.PATH;
    try {
      process.env.HOME = tempRoot;
      // Empty PATH so the test exercises HOME fallback, not PATH.
      process.env.PATH = '';
      invalidateCliCommand('kimi');

      const result = resolveCliCommand('kimi');
      assert.equal(result, officialKimi, 'should find official ~/.kimi-code/bin/kimi');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand('kimi');
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand prefers Kimi Code official binary over legacy HOME/.local/bin/kimi when PATH misses (Unix)',
  { skip: process.platform === 'win32' && 'Unix-only (Kimi Code layout priority)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-kimi-code-priority-'));
    const legacyBin = join(tempRoot, '.local', 'bin');
    const officialBin = join(tempRoot, '.kimi-code', 'bin');
    mkdirSync(legacyBin, { recursive: true });
    mkdirSync(officialBin, { recursive: true });

    const legacyKimi = join(legacyBin, 'kimi');
    const officialKimi = join(officialBin, 'kimi');
    writeFileSync(legacyKimi, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    writeFileSync(officialKimi, '#!/bin/sh\necho official\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    const originalPath = process.env.PATH;
    try {
      process.env.HOME = tempRoot;
      // Empty PATH: resolver must fall back to HOME directories.
      process.env.PATH = '';
      invalidateCliCommand('kimi');

      const result = resolveCliCommand('kimi');
      assert.equal(result, officialKimi, 'should prefer official ~/.kimi-code/bin/kimi over legacy ~/.local/bin/kimi');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand('kimi');
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand prefers official Kimi Code binary over legacy PATH hit (Unix)',
  { skip: process.platform === 'win32' && 'Unix-only (Kimi Code PATH priority)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-kimi-code-path-priority-'));
    const pathBin = join(tempRoot, 'path-bin');
    const officialBin = join(tempRoot, '.kimi-code', 'bin');
    mkdirSync(pathBin, { recursive: true });
    mkdirSync(officialBin, { recursive: true });

    const pathKimi = join(pathBin, 'kimi');
    const officialKimi = join(officialBin, 'kimi');
    writeFileSync(pathKimi, '#!/bin/sh\necho path-legacy\n', { mode: 0o755 });
    writeFileSync(officialKimi, '#!/bin/sh\necho official\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    const originalPath = process.env.PATH;
    try {
      process.env.HOME = tempRoot;
      // PATH contains a legacy `kimi`; official layout is also present.
      process.env.PATH = pathBin;
      invalidateCliCommand('kimi');

      const result = resolveCliCommand('kimi');
      assert.equal(result, officialKimi, 'should prefer official ~/.kimi-code/bin/kimi over legacy PATH hit');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand('kimi');
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'resolveCliCommand does not search HOME/.kimi-code/bin for non-kimi commands (Unix)',
  { skip: process.platform === 'win32' && 'Unix-only (command-specific fallback isolation)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-kimi-code-isolation-'));
    const officialBin = join(tempRoot, '.kimi-code', 'bin');
    mkdirSync(officialBin, { recursive: true });

    const cmdName = `fake-kimi-code-isolated-tool-${process.pid}-${Date.now()}`;
    const fakeBin = join(officialBin, cmdName);
    writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const originalHome = process.env.HOME;
    const originalPath = process.env.PATH;
    try {
      process.env.HOME = tempRoot;
      process.env.PATH = '';
      invalidateCliCommand(cmdName);

      const result = resolveCliCommand(cmdName);
      assert.equal(result, null, 'should not find non-kimi commands in ~/.kimi-code/bin');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand(cmdName);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'Windows PATH skips extensionless bare files and prefers .exe > .cmd > .bat within a directory',
  { skip: process.platform !== 'win32' && 'Windows-only (where.exe precedence)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-win-precedence-'));
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    const cmdName = `fake-win-precedence-${process.pid}-${Date.now()}`;
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = binDir;
      writeFileSync(join(binDir, cmdName), 'bare', 'utf8');
      invalidateCliCommand(cmdName);
      assert.equal(resolveCliCommand(cmdName), null, 'extensionless bare file alone is not runnable');
      writeFileSync(join(binDir, `${cmdName}.bat`), '@echo off\r\n');
      writeFileSync(join(binDir, `${cmdName}.cmd`), '@echo off\r\n');
      writeFileSync(join(binDir, `${cmdName}.exe`), 'MZ');
      invalidateCliCommand(cmdName);
      assert.equal(resolveCliCommand(cmdName), join(binDir, `${cmdName}.exe`));
      rmSync(join(binDir, `${cmdName}.exe`));
      invalidateCliCommand(cmdName);
      assert.equal(resolveCliCommand(cmdName), join(binDir, `${cmdName}.cmd`));
      rmSync(join(binDir, `${cmdName}.cmd`));
      invalidateCliCommand(cmdName);
      assert.equal(resolveCliCommand(cmdName), join(binDir, `${cmdName}.bat`));
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand(cmdName);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'Windows PATH directory order wins over a later directory with a higher-priority extension',
  { skip: process.platform !== 'win32' && 'Windows-only (PATH directory order)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-win-dir-order-'));
    const firstDir = join(tempRoot, 'first');
    const secondDir = join(tempRoot, 'second');
    mkdirSync(firstDir, { recursive: true });
    mkdirSync(secondDir, { recursive: true });
    const cmdName = `fake-win-dir-order-${process.pid}-${Date.now()}`;
    writeFileSync(join(firstDir, `${cmdName}.bat`), '@echo off\r\n');
    writeFileSync(join(secondDir, `${cmdName}.exe`), 'MZ');
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${firstDir}${delimiter}${secondDir}`;
      invalidateCliCommand(cmdName);
      assert.equal(resolveCliCommand(cmdName), join(firstDir, `${cmdName}.bat`));
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand(cmdName);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'Windows registry PATH fallback resolves codeagent only after the process PATH misses',
  { skip: process.platform !== 'win32' && 'Windows-only (registry PATH fallback)' },
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cli-resolve-registry-'));
    const emptyPath = join(tempRoot, 'empty-path');
    const registryDir = join(tempRoot, 'registry-bin');
    mkdirSync(emptyPath, { recursive: true });
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(join(registryDir, 'codeagent.bat'), '@echo off\r\n');
    const otherDir = join(tempRoot, 'other-registry');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'unrelated-tool.bat'), '@echo off\r\n');
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = emptyPath;
      invalidateCliCommand('codeagent');
      assert.equal(
        resolveCliCommand('codeagent', { readRegistryPath: () => [registryDir] }),
        join(registryDir, 'codeagent.bat'),
      );
      // The registry fallback is command-specific; unrelated tools are never widened.
      const other = `unrelated-tool-${process.pid}-${Date.now()}`;
      writeFileSync(join(otherDir, `${other}.bat`), '@echo off\r\n');
      invalidateCliCommand(other);
      assert.equal(resolveCliCommand(other, { readRegistryPath: () => [otherDir] }), null);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      invalidateCliCommand('codeagent');
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('registry PATH parsing expands only supplied env values and preserves user-before-machine order', () => {
  const parsed = parseWindowsRegistryPathQuery(
    'HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;"C:\\Tools";%MISSING%\r\n',
  );
  assert.equal(parsed, '%USERPROFILE%\\bin;"C:\\Tools";%MISSING%');
  const env = { USERPROFILE: 'C:\\Users\\me', CODEAGENT_DISABLE_REGISTRY_PATH: '', CAT_CAFE_DISABLE_REGISTRY_PATH: '' };
  const future = Date.now() + 120_000;
  const dirs = readWindowsRegistryPath(env, {
    now: future,
    readValue: (key) =>
      key.startsWith('HKCU')
        ? '%USERPROFILE%\\bin;"C:\\Tools"'
        : 'C:\\Windows\\System32;C:\\Tools',
  });
  assert.deepEqual(dirs, ['C:\\Users\\me\\bin', 'C:\\Tools', 'C:\\Windows\\System32']);
  assert.deepEqual(
    readWindowsRegistryPath({ ...env, CODEAGENT_DISABLE_REGISTRY_PATH: '1' }, { now: future + 1, readValue: () => 'C:\\x' }),
    [],
  );
});
