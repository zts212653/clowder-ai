import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { requireNoExternalDependencyLinks } from './lib/worktree-direct-release.mjs';
import { fixture, git, SOURCE } from './lib/worktree-finish-fixture.mjs';
import { classifyEntry, LIFECYCLE_POLICIES } from './lib/worktree-reaper-core.mjs';
import { processRefs } from './lib/worktree-reaper-probes.mjs';
import { parseUnixConnections } from './lib/worktree-unix-consumers.mjs';
import { windowsWorktreeBusy } from './lib/worktree-windows-occupancy.mjs';

const real = (p) => realpathSync.native(p);
const linkDir = (target, path) => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
};

function publishedFixture(t, name = 'disposable-proof') {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make(name, 'disposable');
  const remote = join(fx.root, 'published.git');
  git(fx.root, 'init', '--bare', '-q', remote);
  git(fx.repo, 'remote', 'add', 'published', remote);
  return { fx, path, remote };
}

function runRestore({ restore: command }, cwd, env = process.env) {
  const windows = process.platform === 'win32';
  const result = spawnSync(
    windows ? 'powershell.exe' : '/bin/sh',
    windows ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command],
    { cwd, encoding: 'utf8', env: { ...env, LC_ALL: 'C' } },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stderr;
}

function externalSample(fx) {
  const external = join(fx.root, 'external');
  mkdirSync(join(external, 'nested'), { recursive: true });
  writeFileSync(join(external, 'secret.txt'), 'EXTERNAL-DO-NOT-TOUCH\n');
  writeFileSync(join(external, 'nested', 'keep.txt'), 'EXTERNAL-NESTED-KEEP\n');
  return external;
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
  assert.throws(() => fx.finish(path, { cwdProbe: () => ({ cwds: [real(path)], argv: [] }) }), /busy worktree/);

  const receipt = fx.finish(path);
  assert.equal(receipt.storageDisposition, 'removed');
  assert.equal(existsSync(path), false);
  assert.equal(fx.finish(path, { mode: 'check' }).state, 'released');
});

test('disposable restore resumes the original branch and preserves moved or occupied branches', (t) => {
  const { fx, path: a } = publishedFixture(t, 'disposable-restore-a');
  const b = fx.make('disposable-restore-b', 'disposable');
  const branchA = 'test/disposable-restore-a';
  const branchB = 'test/disposable-restore-b';
  const head = (path) => git(path, 'rev-parse', 'HEAD').trim();
  const branch = (path) => git(path, 'branch', '--show-current').trim();
  const status = (path) => git(path, 'status', '--porcelain').trim();
  const finish = (path, ...args) => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./worktree-finish.mjs', import.meta.url)), path, '--source-ref', SOURCE, ...args],
      {
        cwd: fx.repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          CAT_CAFE_CAT_ID: 'codex61-sol',
          CAT_CAFE_DATA_DIR: join(fx.root, 'data'),
          ...(process.platform === 'win32' ? { PSExecutionPolicyPreference: 'Bypass' } : {}),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const roundTrip = (path, expectedBranch) => {
    const expectedHead = head(path);
    const receipt = finish(path);
    assert.equal(receipt.storageDisposition, 'removed');
    runRestore(receipt, fx.repo);
    assert.equal(head(path), expectedHead);
    assert.equal(status(path), '');
    const restoredBranch = branch(path);
    assert.equal(finish(path).storageDisposition, 'removed');
    assert.equal(restoredBranch, expectedBranch);
    assert.equal(finish(path, '--check').state, 'released');
    return receipt;
  };

  git(a, 'push', '-qu', 'published', 'HEAD');
  git(b, 'push', '-qu', 'published', 'HEAD');
  const receipt = roundTrip(b, branchB);

  git(a, 'switch', '--', branchB);
  const occupied = runRestore(receipt, fx.repo);
  assert.match(occupied, /already used by worktree|already checked out/i);
  assert.match(occupied, /restored checkout remains detached/i);
  assert.equal(branch(a), branchB);
  assert.equal(head(a), receipt.head);
  assert.equal(branch(b), '');
  assert.equal(head(b), receipt.head);
  assert.equal(status(b), '');
  git(fx.repo, 'worktree', 'remove', '--', b);

  git(a, 'commit', '--allow-empty', '-qm', 'advance original branch');
  git(a, 'push', '-q', 'published', 'HEAD');
  const advanced = head(a);
  git(a, 'switch', '--', branchA);
  const moved = runRestore(receipt, fx.repo);
  assert.match(moved, /no longer points at the archived commit/i);
  assert.match(moved, /restored checkout remains detached/i);
  assert.equal(git(fx.repo, 'rev-parse', `refs/heads/${branchB}`).trim(), advanced);
  assert.equal(branch(a), branchA);
  assert.equal(status(a), '');
  assert.equal(branch(b), '');
  assert.equal(head(b), receipt.head);
  assert.equal(status(b), '');
  assert.ok(existsSync(receipt.archivePath));
  git(fx.repo, 'worktree', 'remove', '--', b);

  const renamedBranch = `${branchB}-renamed`;
  git(fx.repo, 'branch', '-m', branchB, renamedBranch);
  const missing = runRestore(receipt, fx.repo);
  assert.match(missing, /no longer points at the archived commit/i);
  assert.match(missing, /restored checkout remains detached/i);
  assert.equal(branch(b), '');
  assert.equal(head(b), receipt.head);
  assert.equal(status(b), '');
  assert.equal(git(fx.repo, 'rev-parse', `refs/heads/${renamedBranch}`).trim(), advanced);

  roundTrip(a, branchA);
});

test('disposable restore preserves archived files if the branch advances after the tip check', (t) => {
  const name = 'disposable-restore-race';
  const { fx, path } = publishedFixture(t, name);
  const ref = `refs/heads/test/${name}`;
  const original = readFileSync(join(path, 'README.md'), 'utf8');
  git(path, 'push', '-qu', 'published', 'HEAD');
  const receipt = fx.finish(path);
  assert.equal(receipt.storageDisposition, 'removed');
  const archiveConfig = join(receipt.archivePath, 'git-metadata', 'config.worktree');
  const originalConfig = readFileSync(archiveConfig);

  writeFileSync(join(fx.repo, 'README.md'), 'advanced branch content\n');
  git(fx.repo, 'commit', '-qam', 'advance tracked content');
  const advanced = git(fx.repo, 'rev-parse', 'HEAD').trim();
  assert.equal(git(fx.repo, 'rev-parse', ref).trim(), receipt.head);

  // Let show-ref report the archived tip, but advance the ref before the receipt can act on it.
  const bin = join(fx.root, 'race-bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git.mjs'),
    `import { execFileSync, spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const env = { ...process.env, PATH: process.env.RESTORE_TEST_ORIGINAL_PATH };
const result = spawnSync('git', args, { encoding: 'utf8', env });
const { repo, ref, archived, advanced } = ${JSON.stringify({ repo: fx.repo, ref, archived: receipt.head, advanced })};
if (result.status === 0 && args.at(-1) === ref && result.stdout.trim() === archived) {
  execFileSync('git', ['-C', repo, 'update-ref', ref, advanced, archived], { env });
}
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
process.exitCode = result.status ?? 1;
`,
  );
  const windows = process.platform === 'win32';
  writeFileSync(
    join(bin, windows ? 'git.cmd' : 'git'),
    windows
      ? '@"%RESTORE_TEST_NODE%" "%~dp0git.mjs" %*\r\n'
      : '#!/bin/sh\nexec "$RESTORE_TEST_NODE" "$(dirname "$0")/git.mjs" "$@"\n',
    { mode: 0o755 },
  );
  const warning = runRestore(receipt, fx.repo, {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    RESTORE_TEST_ORIGINAL_PATH: process.env.PATH,
    RESTORE_TEST_NODE: process.execPath,
  });

  assert.equal(git(fx.repo, 'rev-parse', ref).trim(), advanced, 'the branch must race past the archived tip');
  assert.equal(git(path, 'rev-parse', 'HEAD').trim(), receipt.head, 'the restored HEAD must match the archived commit');
  assert.equal(git(path, 'branch', '--show-current').trim(), '');
  assert.equal(git(path, 'status', '--porcelain').trim(), '');
  assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), original);
  assert.deepEqual(readFileSync(archiveConfig), originalConfig);
  assert.deepEqual(readFileSync(git(path, 'rev-parse', '--git-path', 'config.worktree').trim()), originalConfig);
  assert.match(warning, /restored checkout remains detached/i);
  assert.match(warning, /publish a new branch from the restored commit/i);
});

test('macOS netstat identifies the same socket owners in both supported layouts', () => {
  const header = 'Active LOCAL (UNIX) domain sockets\nAddress Type Recv-Q Send-Q Inode Conn Refs Nextref';
  const columns = 'rxbytes txbytes rhiwat shiwat';
  const suffix = 'state options gencnt flags flags1 usecnt rtncnt fltrs Addr';
  const row = 'abc stream 0 0 0 def 0 0 0 0 32768 32768';
  const stats = '00000 00000000 0000000000000100 00000000 00000000 1 0 000000';
  const layouts = [
    [`${columns} pid epid ${suffix}`, `123 0 ${stats}`],
    [`${columns} process:pid ${suffix}`, `Git Monitor:123 ${stats}`],
  ];
  for (const [fields, owner] of layouts) {
    assert.deepEqual(parseUnixConnections(`${header} ${fields}\n${row} ${owner}`).get('abc'), {
      address: 'abc',
      peer: 'def',
      pid: 123,
    });
  }
  const legacy = `${header} ${layouts[0][0]}\n${row} ${layouts[0][1]}`;
  assert.equal(parseUnixConnections(`${legacy}\nunexpected kind 32 which 0xf`).size, 1);
  assert.throws(
    () => parseUnixConnections(`${legacy}\nSome stream sockets may have been deleted.`),
    /connection identity unknown/,
  );
  assert.throws(
    () => parseUnixConnections(`${header} ${columns} owner ${suffix}\n${row}`),
    /connection format unknown/,
  );
  assert.throws(
    () => parseUnixConnections(`${header} ${layouts[0][0]}\n${row} unknown 0 ${stats}`),
    /connection identity unknown/,
  );
});

test('macOS releases a disposable checkout with its native fsmonitor', { skip: process.platform !== 'darwin' }, (t) => {
  const { fx, path } = publishedFixture(t, 'disposable-fsmonitor');
  git(path, 'push', '-qu', 'published', 'HEAD');
  git(path, 'config', '--worktree', 'core.fsmonitor', 'true');
  try {
    git(path, 'fsmonitor--daemon', 'start');
    const gitDir = git(path, 'rev-parse', '--absolute-git-dir').trim();
    const socket = join(gitDir, 'fsmonitor--daemon.ipc');
    assert.ok(lstatSync(socket).isSocket());
    const original = join(gitDir, 'fsmonitor--daemon', 'cookies', 'preserve.txt');
    writeFileSync(original, 'unexpected original');
    assert.throws(
      () => fx.finish(path, { cwdProbe: undefined }),
      /local-only history, Git state, or ignored originals/,
    );
    assert.equal(readFileSync(original, 'utf8'), 'unexpected original');
    assert.ok(lstatSync(socket).isSocket());
    rmSync(original);

    assert.equal(fx.finish(path, { cwdProbe: undefined }).storageDisposition, 'removed');
    assert.equal(existsSync(path), false);
    assert.equal(fx.finish(path, { mode: 'check' }).state, 'released');
  } finally {
    if (existsSync(path)) spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'stop']);
  }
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

test('external dependency links are refused at every depth without following them', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make('guard-unit', 'merged');
  const external = externalSample(fx);

  const rootLink = join(path, 'node_modules');
  linkDir(external, rootLink);
  assert.throws(() => requireNoExternalDependencyLinks(path), /dependency link outside the checkout/);
  rmSync(rootLink);

  const nested = join(path, 'packages', 'shared', 'node_modules');
  mkdirSync(nested, { recursive: true });
  const nestedLink = join(nested, 'external');
  linkDir(external, nestedLink);
  assert.throws(() => requireNoExternalDependencyLinks(path), /dependency link outside the checkout/);
  rmSync(nestedLink);

  const insideTarget = join(path, 'packages', 'shared', 'vendor');
  mkdirSync(insideTarget, { recursive: true });
  const insideLink = join(nested, 'inside');
  linkDir(insideTarget, insideLink);
  assert.doesNotThrow(() => requireNoExternalDependencyLinks(path));

  const deep = join(nested, '.pnpm', 'pkg@1.0.0', 'node_modules');
  mkdirSync(deep, { recursive: true });
  const deepLink = join(deep, 'external');
  linkDir(external, deepLink);
  assert.throws(() => requireNoExternalDependencyLinks(path), /dependency link outside the checkout/);
});

test('an external node_modules link is refused before archive or removal', (t) => {
  const { fx, path } = publishedFixture(t, 'disposable-external-link');
  git(path, 'push', '-qu', 'published', 'HEAD');
  const external = externalSample(fx);
  const modules = join(path, 'packages', 'shared', 'node_modules');
  mkdirSync(modules, { recursive: true });
  const linkPath = join(modules, 'external');
  linkDir(external, linkPath);

  assert.throws(() => fx.finish(path), /dependency link outside the checkout/);
  assert.equal(existsSync(path), true);
  assert.equal(existsSync(join(path, 'README.md')), true);
  assert.equal(existsSync(linkPath), true);
  assert.equal(readFileSync(join(external, 'secret.txt'), 'utf8'), 'EXTERNAL-DO-NOT-TOUCH\n');
  assert.equal(readFileSync(join(external, 'nested', 'keep.txt'), 'utf8'), 'EXTERNAL-NESTED-KEEP\n');
  assert.equal(existsSync(join(fx.root, '.worktree-release-archives')), false);
  assert.equal(existsSync(join(fx.root, '.reaper-quarantine', 'ledger.jsonl')), false);
});

test('a merged checkout also refuses external dependency links before ancestry', (t) => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const path = fx.make('merged-external', 'merged');
  const external = externalSample(fx);
  const modules = join(path, 'packages', 'shared', 'node_modules');
  mkdirSync(modules, { recursive: true });
  linkDir(external, join(modules, 'external'));

  assert.throws(() => fx.finish(path), /dependency link outside the checkout/);
  assert.equal(existsSync(path), true);
  assert.equal(existsSync(join(path, 'README.md')), true);
  assert.equal(readFileSync(join(external, 'secret.txt'), 'utf8'), 'EXTERNAL-DO-NOT-TOUCH\n');
  assert.equal(existsSync(join(fx.root, '.worktree-release-archives')), false);
  assert.equal(existsSync(join(fx.root, '.reaper-quarantine', 'ledger.jsonl')), false);
});

test(
  'Windows retains a disposable checkout when occupancy cannot be verified',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { fx, path } = publishedFixture(t, 'disposable-unknown-occupancy');
    git(path, 'push', '-qu', 'published', 'HEAD');
    if (processRefs({}) !== null) return t.skip('existing process probe is available on this host');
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
    assert.equal(existsSync(join(fx.root, '.reaper-quarantine', 'ledger.jsonl')), false);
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
