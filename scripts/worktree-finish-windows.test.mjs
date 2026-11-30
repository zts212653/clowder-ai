import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fixture, git } from './lib/worktree-finish-fixture.mjs';

const windows = { skip: process.platform !== 'win32' };
const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function assertPrivate(path, root = false) {
  const report = execFileSync(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `
    $env:PSModulePath = [IO.Path]::Combine($PSHOME,'Modules')
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.SecurityIdentifier]
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl = Get-Acl -LiteralPath $env:CLOWDER_TEST_ARCHIVE_PATH
    $grants = @($acl.GetAccessRules($true,$true,$sid) | Where-Object {
      $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin @($user,'S-1-5-18','S-1-5-32-544')
    })
    $owner = $acl.GetOwner($sid).Value
    @{ownerMatches=($owner -eq $user); trustedOwner=($owner -in @($user,'S-1-5-18','S-1-5-32-544')); foreignGrants=$grants.Count} | ConvertTo-Json -Compress
  `,
    ],
    { env: { ...process.env, CLOWDER_TEST_ARCHIVE_PATH: path }, windowsHide: true, encoding: 'utf8' },
  );
  const { ownerMatches, trustedOwner, foreignGrants } = JSON.parse(report);
  assert.equal(trustedOwner, true);
  assert.equal(foreignGrants, 0);
  if (root) assert.equal(ownerMatches, true);
}

test('Windows finish and its restore receipt preserve a real nested original and linked Git checkout', windows, (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make('cat-cafe-owner-proof');
  const original = join(path, '.cat-cafe', 'nested', 'original.bin');
  mkdirSync(dirname(original), { recursive: true });
  const bytes = Buffer.from([0, 13, 10, 255]);
  writeFileSync(original, bytes);
  execFileSync('icacls.exe', [original, '/grant', '*S-1-1-0:R'], { windowsHide: true });
  const head = git(path, 'rev-parse', 'HEAD').trim();
  const receipt = fx.finish(path);
  assert.equal(receipt.storageDisposition, 'removed');
  assert.equal(existsSync(path), false);
  const archived = join(receipt.archivePath, 'files', '.cat-cafe', 'nested', 'original.bin');
  assert.deepEqual(readFileSync(archived), bytes);
  assertPrivate(dirname(receipt.archivePath), true);
  assertPrivate(archived);
  assert.equal(fx.finish(path, { mode: 'check' }).archivePath, receipt.archivePath);
  execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', receipt.restore], { windowsHide: true });
  assert.deepEqual(readFileSync(original), bytes);
  assertPrivate(path, true);
  assertPrivate(original);
  assert.equal(git(path, 'rev-parse', 'HEAD').trim(), head);
  assert.match(git(path, 'config', '--worktree', '--get', 'catcafe.lifecycle.owner'), /codex61-sol/);
});

test('Windows finish retains a checkout when the existing archive root grants Everyone read access', windows, (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const seed = fx.finish(fx.make('cat-cafe-archive-seed'));
  const owned = dirname(seed.archivePath);
  const path = fx.make();
  execFileSync('icacls.exe', [owned, '/grant', '*S-1-1-0:(OI)(CI)R'], { windowsHide: true });
  assert.throws(() => fx.finish(path), /archive root grants untrusted access/);
  assert.throws(() => fx.finish(seed.path, { mode: 'check' }), /archive root grants untrusted access/);
  const restore = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', seed.restore], { windowsHide: true });
  assert.equal(restore.status, 1);
  assert.equal(existsSync(seed.path), false);
  assert.equal(readFileSync(join(path, 'README.md'), 'utf8').trim(), 'original');
  assert.match(git(fx.repo, 'worktree', 'list', '--porcelain'), /cat-cafe-finish/);
});

test('Windows restore reports how to preserve a partially restored checkout before retrying', windows, (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make('cat-cafe-partial-restore');
  const relative = join('.cat-cafe', 'original.bin');
  mkdirSync(dirname(join(path, relative)), { recursive: true });
  const bytes = Buffer.from([0, 5, 13, 10, 255]);
  writeFileSync(join(path, relative), bytes);
  const head = git(path, 'rev-parse', 'HEAD').trim();
  const receipt = fx.finish(path);
  const archived = join(receipt.archivePath, 'files', relative);
  const attempted = spawnSync(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `
        $file = [IO.File]::Open($env:CLOWDER_TEST_LOCKED_FILE, 'Open', 'Read', 'None')
        try {
          & ([IO.Path]::Combine($PSHOME,'powershell.exe')) -NoProfile -NonInteractive -EncodedCommand $env:CLOWDER_TEST_RESTORE
          exit $LASTEXITCODE
        } finally {
          $file.Dispose()
        }
      `,
    ],
    {
      env: {
        ...process.env,
        CLOWDER_TEST_LOCKED_FILE: archived,
        CLOWDER_TEST_RESTORE: receipt.restore.split(' ').at(-1),
      },
      windowsHide: true,
      encoding: 'utf8',
    },
  );
  assert.ok(attempted.status >= 8, attempted.stderr);
  assert.equal(git(path, 'rev-parse', 'HEAD').trim(), head);
  assert.match(attempted.stderr, /git worktree move/);
  assert.ok(attempted.stderr.includes(receipt.path));

  const updated = Buffer.from('new local edits');
  writeFileSync(join(path, relative), updated);
  const backup = join(fx.root, 'cat-cafe-preserved-partial');
  assert.equal(existsSync(backup), false);
  git(fx.repo, 'worktree', 'move', '--', path, backup);
  execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', receipt.restore], { windowsHide: true });
  assert.deepEqual(readFileSync(join(path, relative)), bytes);
  assert.deepEqual(readFileSync(join(backup, relative)), updated);
  assert.deepEqual(readFileSync(archived), bytes);
  assert.equal(git(path, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(git(backup, 'rev-parse', 'HEAD').trim(), head);
});
