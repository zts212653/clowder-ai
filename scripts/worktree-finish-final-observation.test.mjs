import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { fixture, idle } from './lib/worktree-finish-fixture.mjs';
import { processRefs } from './lib/worktree-reaper-probes.mjs';

for (const startAfterProbe of [3, 4]) {
  test(`original hashing after process probe ${startAfterProbe} cannot release a newly occupied checkout`, async (t) => {
    const fx = fixture();
    const path = fx.make();
    fs.mkdirSync(join(path, '.cat-cafe'));
    fs.writeFileSync(join(path, '.cat-cafe/original.bin'), Buffer.alloc(65536, 7));
    const ready = join(fx.root, 'consumer-ready');
    let child;
    let closed;
    let probes = 0;
    const originalRead = fs.readSync;
    mock.method(fs, 'readSync', (...args) => {
      if (!child && probes === startAfterProbe && fs.existsSync(path)) {
        child = spawn(
          process.execPath,
          ['-e', `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`],
          { cwd: path, stdio: 'ignore' },
        );
        closed = once(child, 'exit');
        const until = Date.now() + 5000;
        while (!fs.existsSync(ready) && Date.now() < until)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        assert(fs.existsSync(ready), 'the real consumer entered its cwd before hashing continued');
      }
      return originalRead(...args);
    });
    syncBuiltinESMExports();
    try {
      let failure;
      let receipt;
      try {
        receipt = fx.finish(path, {
          cwdProbe: () => {
            probes += 1;
            return probes === 4 ? processRefs({ excludePids: [process.pid], observerPid: process.pid }) : idle();
          },
        });
      } catch (error) {
        failure = error;
      }
      if (startAfterProbe === 3) {
        assert(child, 'exercise a real consumer entering during the full originals hash');
        process.kill(child.pid, 0);
        assert.match(failure?.message ?? '', /busy.*cwd.*pid=/);
        assert(fs.existsSync(path));
      } else {
        if (child) process.kill(child.pid, 0);
        t.diagnostic(
          JSON.stringify({ probes, consumerStillAlive: !!child, storageDisposition: receipt?.storageDisposition }),
        );
        assert.equal(
          Boolean(child),
          false,
          'no file hashing may reopen the window after the final process observation',
        );
        assert.equal(receipt?.storageDisposition, 'removed');
      }
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      child?.kill('SIGTERM');
      if (closed) await closed;
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });
}

for (const change of [
  'rewrite-restoring-mtime',
  'new-root-file',
  'new-file-in-empty-directory',
  'delete',
  'permissions',
]) {
  test(`the final process observation cannot hide original change: ${change}`, () => {
    const fx = fixture();
    const path = fx.make();
    const original = join(path, '.cat-cafe/original.txt');
    const empty = join(path, '.cat-cafe/previously-empty/deep');
    fs.mkdirSync(empty, { recursive: true });
    fs.writeFileSync(original, 'original');
    const initial = fs.statSync(original);
    let probes = 0;
    try {
      assert.throws(
        () =>
          fx.finish(path, {
            cwdProbe: () => {
              if (++probes === 4) {
                if (change === 'rewrite-restoring-mtime') {
                  fs.writeFileSync(original, 'changed!');
                  fs.utimesSync(original, initial.atime, initial.mtime);
                }
                if (change === 'new-root-file') fs.writeFileSync(join(path, '.env.local'), 'new original');
                if (change === 'new-file-in-empty-directory') fs.writeFileSync(join(empty, 'new.txt'), 'new original');
                if (change === 'delete') fs.unlinkSync(original);
                if (change === 'permissions') fs.chmodSync(original, 0o600);
              }
              return idle();
            },
          }),
        /original.*changed/,
      );
      assert(fs.existsSync(path));
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });
}

test('rebuildable cache changes do not invalidate the originals metadata fence', () => {
  const fx = fixture();
  const path = fx.make();
  fs.mkdirSync(join(path, 'node_modules/pkg'), { recursive: true });
  let probes = 0;
  try {
    const receipt = fx.finish(path, {
      cwdProbe: () => {
        if (++probes === 4) fs.writeFileSync(join(path, 'node_modules/pkg/cache'), 'rebuildable');
        return idle();
      },
    });
    assert.equal(receipt.storageDisposition, 'removed');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
