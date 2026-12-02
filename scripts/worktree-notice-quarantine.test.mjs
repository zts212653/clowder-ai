import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, git, idle } from './lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { previewWorktreePolicy } from './lib/worktree-policy-preview.mjs';
import { windowsWorktreeBusy } from './lib/worktree-windows-occupancy.mjs';
import { quarantineMergedNotice } from './worktree-notice-quarantine.mjs';
import { ownerWorktreeRetention } from './worktree-owner-retention.mjs';

test('a scheduled merged notice holds a new pin and moves only a proven old checkout with a restore receipt', async () => {
  const f = fixture();
  try {
    const path = f.make('scheduled-merged');
    const original = readFileSync(join(path, 'README.md'), 'utf8');
    const head = git(path, 'rev-parse', 'HEAD').trim();
    const born = git(path, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
    const sourceRef = 'pr:zts212653/clowder-ai#42';
    const origin = { threadId: 'thread_original', userId: 'owner', sourceRef, role: 'review' };
    git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
    git(f.repo, 'remote', 'add', 'upstream', 'https://github.com/zts212653/clowder-ai.git');
    git(f.repo, 'update-ref', 'refs/remotes/upstream/next', head);
    const notice = {
      ...origin,
      path,
      head,
      owner: 'codex61-sol',
      key: mergedNoticeKey(f.repo, path, head, 'codex61-sol', sourceRef, head, born),
    };
    const options = {
      repo: f.repo,
      notice,
      now: Date.now() + 7 * 86_400_000 + 60_000,
      cwdProbe: idle,
      readPr: () => ({ sourceRef, baseRef: 'next', mergedAt: head, state: 'MERGED', commits: [head] }),
      readOwnerState: async () => ({ owned: true, pinned: false, working: false }),
    };
    let reads = 0;
    const changed = await quarantineMergedNotice({
      ...options,
      readOwnerState: async () => ({ owned: true, pinned: ++reads === 2, working: false }),
    });
    assert.equal(changed.reason, 'owner-pinned');
    assert.equal(existsSync(path), true);
    reads = 0;
    const lateFile = join(path, 'tmp', 'late.env');
    const lateWrite = await quarantineMergedNotice({
      ...options,
      readOwnerState: async () => {
        if (++reads === 2) {
          mkdirSync(join(path, 'tmp'));
          writeFileSync(lateFile, 'new original');
        }
        return { owned: true, pinned: false, working: false };
      },
    });
    assert.equal(lateWrite.reason, 'preserved-git-state');
    assert.equal(readFileSync(lateFile, 'utf8'), 'new original');
    rmSync(lateFile);
    rmdirSync(join(path, 'tmp'));
    const ownerState = await options.readOwnerState();
    const sevenDaysAgo = options.now - 7 * 86_400_000;
    assert.equal(
      (
        await quarantineMergedNotice({
          ...options,
          readOwnerState: async () => ({ ...ownerState, lastActiveAt: sevenDaysAgo }),
        })
      ).reason,
      'recently-active',
    );
    assert.equal(
      (
        await quarantineMergedNotice({
          ...options,
          readOwnerState: async () => ({ ...ownerState, shared: true }),
        })
      ).reason,
      'shared-worktree',
    );
    assert.equal(existsSync(path), true);
    assert.equal((await quarantineMergedNotice({ ...options, now: options.now - 120_000 })).reason, 'recently-active');
    assert.equal(
      (await quarantineMergedNotice({ ...options, readPr: () => ({ ...options.readPr(), baseRef: 'main' }) })).reason,
      'merge-unverified',
    );
    assert.equal(
      (await quarantineMergedNotice({ ...options, notice: { ...notice, userId: 'other' } })).reason,
      'origin-changed',
    );
    const preview = (retain, readOwnerState = options.readOwnerState) =>
      previewWorktreePolicy({
        ...options,
        repos: [f.repo],
        userId: 'owner',
        retain,
        readOwnerState,
      });
    // Writing back the same bytes can leave both git status and the directory mtime unchanged.
    const written = new Date(sevenDaysAgo);
    utimesSync(join(path, 'README.md'), written, written);
    assert.equal(git(path, 'status', '--porcelain').trim(), '');
    const protectedWrite = (await preview(0)).projects[0].decisions[0];
    assert.equal(protectedWrite.reason, 'recently-active');
    assert.equal(protectedWrite.lastActivityAt, sevenDaysAgo);
    assert.equal(protectedWrite.activitySource, 'worktree-file');
    assert.equal((await quarantineMergedNotice(options)).reason, 'recently-active');
    const outsideWindow = new Date(sevenDaysAgo - 1_000);
    utimesSync(join(path, 'README.md'), outsideWindow, outsideWindow);
    const ignored = join(path, 'tmp', 'fixture.env');
    mkdirSync(join(path, 'tmp'));
    writeFileSync(ignored, 'fixture=1');
    utimesSync(ignored, written, written);
    assert.equal(git(path, 'status', '--porcelain').trim(), '');
    assert.equal(git(path, 'check-ignore', 'tmp/fixture.env').trim(), 'tmp/fixture.env');
    const protectedIgnored = (await preview(0)).projects[0].decisions[0];
    assert.equal(protectedIgnored.reason, 'recently-active');
    assert.equal(protectedIgnored.lastActivityAt, sevenDaysAgo);
    assert.equal(protectedIgnored.activitySource, 'worktree-file');
    assert.equal((await quarantineMergedNotice(options)).reason, 'recently-active');
    utimesSync(ignored, outsideWindow, outsideWindow);
    const oldIgnored = await preview(0);
    assert.equal(oldIgnored.projects[0].decisions[0].reason, 'preserved-git-state');
    assert.deepEqual(oldIgnored.manual, []);
    assert.equal(readFileSync(ignored, 'utf8'), 'fixture=1');
    rmSync(ignored);
    rmdirSync(join(path, 'tmp'));
    assert.equal((await preview(15)).projects[0].decisions[0].reason, 'retained-by-count');
    const selection = await preview(0);
    assert.equal(selection.projects[0].decisions[0].decision, 'isolate');
    assert.equal(
      (await preview(0, async () => ({ ...ownerState, shared: true }))).projects[0].decisions[0].reason,
      'shared-worktree',
    );
    assert.equal(existsSync(path), true);
    const automatic = (retain) =>
      ownerWorktreeRetention({
        ...options,
        repos: [f.repo],
        userId: 'owner',
        action: { action: 'isolate-eligible', retain },
        cwdProbe: process.platform === 'win32' ? undefined : idle,
      });
    assert.deepEqual((await automatic(15)).completed, []);
    assert.equal(existsSync(path), true);
    const [done] = (await automatic(0)).completed;
    assert.equal(done.kind, 'merged-quarantined');
    assert.equal(existsSync(path), false);
    assert.equal(readFileSync(join(done.archivePath, 'README.md'), 'utf8'), original);
    const selectedNotice = { ...options, notice: selection.manual[0].notice };
    const replay = await quarantineMergedNotice(selectedNotice);
    assert.equal(replay.archivePath, done.archivePath, JSON.stringify(replay));
    git(f.repo, 'worktree', 'move', done.archivePath, path);
    assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), original);
    assert.equal((await quarantineMergedNotice(selectedNotice)).reason, 'restored-worktree');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test(
  'Windows protects a live checkout with a nested cwd, open file or loaded script outside the checkout',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = fixture();
    try {
      const path = f.make('windows-use');
      const nested = join(path, 'nested');
      mkdirSync(nested);
      const code = `const fs=require('node:fs');let fd;process.on('message',m=>{
      if(m==='exit'){if(fd)fs.closeSync(fd);process.disconnect();return;}
      if(m.file)fd=fs.openSync(m.file,'r');process.send('ready');
    });`;
      const script = join(path, 'active.cjs');
      writeFileSync(script, code);
      assert.equal(windowsWorktreeBusy(path), false);
      for (const use of ['nested-cwd', 'open-file', 'loaded-script']) {
        const child = spawn(process.execPath, use === 'loaded-script' ? [script] : ['-e', code], {
          cwd: use === 'nested-cwd' ? nested : f.root,
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        try {
          const ready = once(child, 'message');
          child.send(use === 'open-file' ? { file: join(path, 'README.md') } : {});
          await ready;
          assert.equal(windowsWorktreeBusy(path), true, use);
        } finally {
          const exited = once(child, 'exit');
          child.send('exit');
          await exited;
        }
      }
      assert.equal(windowsWorktreeBusy(path), false, 'same checkout after the fixture processes exit');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
