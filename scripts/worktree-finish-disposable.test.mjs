import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, git } from './lib/worktree-finish-fixture.mjs';
import { classifyEntry, LIFECYCLE_POLICIES } from './lib/worktree-reaper-core.mjs';
import { windowsWorktreeBusy } from './lib/worktree-windows-occupancy.mjs';

const real = (p) => realpathSync.native(p);

function publishedFixture(t, name = 'disposable-proof') {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make(name, 'disposable');
  const remote = join(fx.root, 'published.git');
  git(fx.root, 'init', '--bare', '-q', remote);
  git(fx.repo, 'remote', 'add', 'published', remote);
  return { fx, path, remote };
}

test('a disposable checkout requires its live published ref before immediate release', (t) => {
  const { fx, path, remote } = publishedFixture(t);

  // No upstream at all: nothing can prove the checkout is recoverable.
  assert.throws(() => fx.finish(path), /published upstream/);

  git(path, 'push', '-qu', 'published', 'HEAD');
  writeFileSync(join(path, 'README.md'), 'dirty\n');
  assert.throws(() => fx.finish(path), /dirty worktree/);
  git(path, 'restore', 'README.md');

  git(path, 'commit', '--allow-empty', '-qm', 'unpublished');
  assert.throws(() => fx.finish(path), /published upstream/);
  git(path, 'push', '-q');

  // The advertised ref may still point at the commit; deleting it must not release.
  git(fx.root, '--git-dir', remote, 'update-ref', '-d', 'refs/heads/test/disposable-proof');
  assert.throws(() => fx.finish(path), /published upstream/);
  git(path, 'push', '-q');

  // In-use always wins over the disposable policy.
  assert.throws(() => fx.finish(path, { cwdProbe: () => ({ cwds: [path], argv: [] }) }), /busy worktree/);

  const receipt = fx.finish(path);
  assert.equal(receipt.storageDisposition, 'removed');
  assert.equal(existsSync(path), false);
  assert.equal(fx.finish(path, { mode: 'check' }).state, 'released');
});

test('a disposable checkout keeps local-only history, Git state, and ignored originals', (t) => {
  const { fx, path } = publishedFixture(t, 'disposable-local-only');
  git(path, 'push', '-qu', 'published', 'HEAD');

  const original = join(path, '.cat-cafe', 'private.txt');
  mkdirSync(join(path, '.cat-cafe'));
  writeFileSync(original, 'owned original\n');
  assert.throws(() => fx.finish(path), /ignored originals/);
  rmSync(join(path, '.cat-cafe'), { recursive: true, force: true });

  git(path, 'commit', '--allow-empty', '-qm', 'local only');
  assert.throws(() => fx.finish(path), /published upstream/);
  git(path, 'push', '-q');
  // Reflog-only commit: restore the published HEAD, but the dropped commit stays only in the reflog.
  git(path, 'commit', '--allow-empty', '-qm', 'reflog only');
  git(path, 'reset', '-q', '--hard', 'HEAD~1');
  assert.throws(() => fx.finish(path), /local-only history/);
});

test('disposable is explicit-finish only and never enters automatic quarantine', () => {
  assert.ok(LIFECYCLE_POLICIES.includes('disposable'));
  const lifecycle = { owner: 'codex61-sol', policy: 'disposable', createdAt: new Date().toISOString() };
  const entry = {
    name: 'cat-cafe-disposable',
    kind: 'worktree',
    isMain: false,
    locked: false,
    busy: false,
    trackedChanges: 0,
    untrackedPreserved: 0,
    lifecycle,
  };
  assert.deepEqual(classifyEntry(entry), { verdict: 'keep', reason: 'explicit-finish-required' });
});

test('worktree-new refuses to retrofit disposable onto an existing checkout', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make('disposable-declared', 'merged');
  const args = [
    fileURLToPath(new URL('./worktree-new.mjs', import.meta.url)),
    path,
    '--declare-only',
    '--owner',
    'codex61-sol',
    '--policy',
    'disposable',
  ];
  const run = () => execFileSync(process.execPath, args, { cwd: fx.repo, encoding: 'utf8', stdio: 'pipe' });
  assert.throws(run, /disposable policy must be declared when creating a checkout/);
});

test(
  'Windows release removes a dangling pnpm junction under a long dependency path',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { fx, path } = publishedFixture(t, 'disposable-junction');
    git(path, 'push', '-qu', 'published', 'HEAD');

    const modules = join(path, 'node_modules');
    const destination = join(modules, '.pnpm', 'typescript@5.9.3', 'node_modules', 'typescript');
    const deep = join(destination, 'lib', 'fixtures'.repeat(15));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'index.d.ts'), 'export {};');
    symlinkSync(destination, join(modules, 'typescript'), 'junction');

    const receipt = fx.finish(path);
    assert.equal(receipt.storageDisposition, 'removed');
    assert.equal(existsSync(path), false);
  },
);

test(
  'Windows --check canonicalizes an NTFS 8.3 short parent after release',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { fx, path } = publishedFixture(t, 'disposable-short-parent');
    git(path, 'push', '-qu', 'published', 'HEAD');
    const shortRoot = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${fx.root.replaceAll("'", "''")}').ShortPath`,
      ],
      { encoding: 'utf8' },
    ).trim();
    if (shortRoot.toLowerCase() === real(fx.root).toLowerCase()) return t.skip('NTFS 8.3 short names unavailable');

    assert.equal(fx.finish(path).storageDisposition, 'removed');
    const shortPath = join(shortRoot, basename(path));
    assert.notEqual(shortPath, path);
    assert.equal(fx.finish(shortPath, { mode: 'check' }).state, 'released');
  },
);

test('an external node_modules link is refused before archive or removal', (t) => {
  const { fx, path } = publishedFixture(t, 'disposable-external-link');
  git(path, 'push', '-qu', 'published', 'HEAD');

  const external = join(fx.root, 'external');
  mkdirSync(join(external, 'nested'), { recursive: true });
  writeFileSync(join(external, 'secret.txt'), 'EXTERNAL-DO-NOT-TOUCH\n');
  writeFileSync(join(external, 'nested', 'keep.txt'), 'EXTERNAL-NESTED-KEEP\n');
  const linkPath = join(path, 'packages', 'shared', 'node_modules');
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(external, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

  assert.throws(() => fx.finish(path), /dependency link outside the checkout/);
  assert.equal(existsSync(path), true);
  assert.equal(existsSync(join(path, 'README.md')), true);
  assert.equal(existsSync(linkPath), true);
  assert.equal(readFileSync(join(external, 'secret.txt'), 'utf8'), 'EXTERNAL-DO-NOT-TOUCH\n');
  assert.equal(readFileSync(join(external, 'nested', 'keep.txt'), 'utf8'), 'EXTERNAL-NESTED-KEEP\n');
  assert.equal(existsSync(join(fx.root, '.worktree-release-archives')), false);
  assert.equal(existsSync(join(fx.root, '.reaper-quarantine')), false);
});

test(
  'Windows retains a disposable checkout when occupancy cannot be verified',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { fx, path } = publishedFixture(t, 'disposable-unknown-occupancy');
    git(path, 'push', '-qu', 'published', 'HEAD');
    const previous = process.env.SystemRoot;
    process.env.SystemRoot = '';
    t.after(() => {
      if (previous === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previous;
    });

    assert.throws(() => fx.finish(path, { cwdProbe: undefined }), /process state unknown/);
    assert.equal(existsSync(path), true);
    assert.equal(existsSync(join(path, 'README.md')), true);
    assert.equal(existsSync(join(fx.root, '.worktree-release-archives')), false);
    assert.equal(existsSync(join(fx.root, '.reaper-quarantine')), false);
  },
);

test(
  'Windows native occupancy keeps a live disposable checkout and releases an idle one',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { fx, path: busy } = publishedFixture(t, 'disposable-live');
    const idle = fx.make('disposable-idle', 'disposable');
    git(busy, 'push', '-qu', 'published', 'HEAD');
    git(idle, 'push', '-qu', 'published', 'HEAD');
    const previous = process.env.PSExecutionPolicyPreference;
    process.env.PSExecutionPolicyPreference = 'Bypass';
    t.after(() => {
      if (previous === undefined) delete process.env.PSExecutionPolicyPreference;
      else process.env.PSExecutionPolicyPreference = previous;
    });
    if (windowsWorktreeBusy(busy) === null) return t.skip('native occupancy probe unavailable');

    const code = `const fs=require('node:fs');let fd;process.on('message',m=>{if(m==='exit'){if(fd)fs.closeSync(fd);process.disconnect();return;}if(m.file)fd=fs.openSync(m.file,'r');process.send('ready');});`;
    const child = spawn(process.execPath, ['-e', code], {
      cwd: busy,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    try {
      const ready = once(child, 'message');
      child.send({ file: join(busy, 'README.md') });
      await ready;
      assert.equal(windowsWorktreeBusy(busy), true);
      assert.throws(() => fx.finish(busy, { cwdProbe: undefined }), /busy worktree/);
      assert.equal(existsSync(busy), true);
    } finally {
      const exited = once(child, 'exit');
      child.send('exit');
      await exited;
    }
    assert.equal(fx.finish(busy, { cwdProbe: undefined }).storageDisposition, 'removed');
    assert.equal(fx.finish(idle, { cwdProbe: undefined }).storageDisposition, 'removed');
  },
);
