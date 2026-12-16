import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = [
  'build-desktop.ps1',
  'build-middleware-gate.ps1',
  'build-release.ps1',
  'offline-cache.ps1',
  'prepare-offline-cache.ps1',
].map((name) => fileURLToPath(new URL(`./scripts/${name}`, import.meta.url)));

function parseWith(executable, files) {
  const root = mkdtempSync(join(tmpdir(), 'clowder-ps-parse-'));
  try {
    const script = join(root, 'parse.ps1');
    writeFileSync(
      script,
      [
        'param([string]$FilesJson)',
        '$failed = $false',
        '$files = $FilesJson | ConvertFrom-Json',
        'foreach ($file in $files) {',
        '  $tokens = $null; $errors = $null',
        '  [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)',
        '  if ($errors.Count -gt 0) {',
        '    $failed = $true',
        '    $errors | ForEach-Object { "{0}:{1}: {2}" -f $file, $_.Extent.StartLineNumber, $_.Message }',
        '  }',
        '}',
        'if ($failed) { exit 1 }',
        'Write-Output "PARSE_OK"',
      ].join('\n'),
      'ascii',
    );
    const result = spawnSync(
      executable,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-FilesJson', JSON.stringify(files)],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 },
    );
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PARSE_OK/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Windows build PowerShell files are ASCII-only', () => {
  for (const script of [...scripts, fileURLToPath(new URL('./build-windows.cmd', import.meta.url))]) {
    const bytes = readFileSync(script);
    assert.equal(
      bytes.some((byte) => byte > 0x7f),
      false,
      `${script} must be ASCII-only`,
    );
  }
});

test(
  'Windows build PowerShell files parse under Windows PowerShell 5.1',
  { skip: process.platform !== 'win32' },
  () => {
    parseWith('powershell.exe', scripts);
  },
);

test(
  'Windows build PowerShell files parse under PowerShell 7 when available',
  { skip: process.platform !== 'win32' },
  () => {
    const probe = spawnSync('pwsh.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (probe.status !== 0) return;
    parseWith('pwsh.exe', scripts);
  },
);
