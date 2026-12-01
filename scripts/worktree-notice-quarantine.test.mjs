import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import { fixture, git, idle, worktreeRepositoryTargets } from './lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import {
  belongsToQuarantineRepo,
  moveToQuarantine,
  quarantineRoot,
  readQuarantineRecords,
} from './lib/worktree-quarantine.mjs';
import { windowsWorktreeBusy } from './lib/worktree-windows-occupancy.mjs';
import { inventoryCommand } from './worktree-inventory.mjs';
import { quarantinedNotices, quarantineMergedNotice } from './worktree-notice-quarantine.mjs';

test('two repositories sharing a quarantine directory each replay their own new or legacy History', () => {
  const f = fixture();
  try {
    const sibling = join(f.root, "sibling's repo");
    git(f.repo, 'clone', '-q', f.repo, sibling);
    const siblingLink = join(f.root, 'linked repo');
    symlinkSync(sibling, siblingLink, 'junction');
    const linkedMove = "legacy-link's move";
    const childLink = join(sibling, 'linked child');
    for (const repo of [f.repo, sibling]) mkdirSync(join(repo, 'child'));
    symlinkSync(join(sibling, 'child'), childLink, 'junction');
    const legacyNames = ['legacy', 'legacy-git', linkedMove, 'legacy-parent', 'legacy-trailing'];
    const root = quarantineRoot(f.root);
    for (const [repo, label] of [
      [f.repo, 'current'],
      [sibling, 'legacy'],
      [git(sibling, 'rev-parse', '--show-toplevel').trim(), 'legacy-git'],
      [siblingLink, linkedMove],
      [`${siblingLink}${sep}`, 'legacy-trailing'],
      [`${childLink}${sep}..`, 'legacy-parent'],
    ]) {
      const path = join(f.root, label);
      git(repo, 'worktree', 'add', '-q', '--detach', path, 'HEAD');
      const head = git(repo, 'rev-parse', 'HEAD').trim();
      moveToQuarantine({
        repo,
        root,
        entry: {
          registered: true,
          path,
          name: label,
          kind: 'worktree',
          notice: {
            path,
            head,
            userId: 'owner',
            owner: 'agent',
            threadId: 'thread_original',
            sourceRef: 'pr:fixture/repo#42',
            key: label,
          },
        },
      });
    }
    const ledgerPath = join(root, 'ledger.jsonl');
    const rows = readFileSync(ledgerPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const record = JSON.parse(line);
        if (basename(record.from).startsWith('legacy')) {
          delete record.repo;
          delete record.gitDir;
        }
        return `${JSON.stringify(record)}\n`;
      });
    writeFileSync(ledgerPath, rows.join(''));
    const receipts = [...readQuarantineRecords(root, { details: true }).values()];
    const receipt = receipts.find((row) => row.notice.key === linkedMove);
    for (const changed of [
      { from: `${receipt.from}-other` },
      { to: `${receipt.to}-other` },
      { restore: `${receipt.restore} extra` },
      { repo: f.repo },
    ]) {
      assert.equal(belongsToQuarantineRepo({ ...receipt, ...changed }, sibling), false);
    }
    for (const [repo, expected] of [
      [f.repo, ['current']],
      [sibling, legacyNames],
    ]) {
      for (const flags of [['--quarantine-notices'], ['--notices', '--merged']]) {
        const inventory = inventoryCommand(['--repo', repo, ...flags]);
        assert.deepEqual(
          inventory.notices
            .filter((n) => n.kind === 'merged-quarantined')
            .map((n) => basename(n.path))
            .sort(),
          expected,
          `${flags.join(' ')}: writer ${repo}, inventory ${inventory.repo}`,
        );
      }
    }
    assert.deepEqual(
      quarantinedNotices(`${sibling}/.`)
        .map((notice) => basename(notice.path))
        .sort(),
      legacyNames,
      'a second spelling of the owning repository must replay the same legacy move',
    );
    renameSync(siblingLink, join(f.root, 'former link'));
    symlinkSync(f.repo, siblingLink, 'junction');
    renameSync(childLink, join(sibling, 'former child link'));
    symlinkSync(join(f.repo, 'child'), childLink, 'junction');
    for (const repo of [f.repo, siblingLink]) {
      assert.deepEqual(
        quarantinedNotices(repo).map((notice) => basename(notice.path)),
        ['current'],
        'retargeting a repository link must not transfer the old checkout to its sibling',
      );
    }
    for (const row of receipts.filter((item) => ['legacy-parent', 'legacy-trailing'].includes(item.notice.key))) {
      git(sibling, 'worktree', 'move', row.to, join(f.root, `relocated-${row.notice.key}`));
      assert.ok(!existsSync(row.from) && !existsSync(row.to));
      assert.equal(
        belongsToQuarantineRepo(row, f.repo),
        false,
        'a missing checkout cannot corroborate a retargeted link',
      );
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const { repository, remote, baseRef } of worktreeRepositoryTargets()) {
  test(`a scheduled merged notice holds a new pin and moves only a proven old checkout with a restore receipt (${repository}, ${remote}/${baseRef})`, async () => {
    const f = fixture();
    try {
      const path = f.make('scheduled-merged');
      const original = readFileSync(join(path, 'README.md'), 'utf8');
      const head = git(path, 'rev-parse', 'HEAD').trim();
      const born = git(path, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
      const sourceRef = `pr:${repository}#42`;
      const origin = { threadId: 'thread_original', userId: 'owner', sourceRef, role: 'review' };
      git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
      git(f.repo, 'remote', 'add', remote, `https://github.com/${repository}.git`);
      git(f.repo, 'update-ref', `refs/remotes/${remote}/${baseRef}`, head);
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
        readPr: () => ({ sourceRef, baseRef, mergedAt: head, state: 'MERGED', commits: [head] }),
        readOwnerState: async () => ({ owned: true, pinned: false, working: false }),
      };
      let reads = 0;
      const changed = await quarantineMergedNotice({
        ...options,
        readOwnerState: async () => ({ owned: true, pinned: ++reads === 2, working: false }),
      });
      assert.equal(changed.reason, 'owner-pinned');
      assert.equal(existsSync(path), true);
      assert.equal(
        (await quarantineMergedNotice({ ...options, now: options.now - 120_000 })).reason,
        'recently-active',
      );
      assert.equal(
        (
          await quarantineMergedNotice({
            ...options,
            readPr: () => ({ ...options.readPr(), baseRef: baseRef === 'next' ? 'main' : 'next' }),
          })
        ).reason,
        'merge-unverified',
      );
      assert.equal(
        (await quarantineMergedNotice({ ...options, notice: { ...notice, userId: 'other' } })).reason,
        'origin-changed',
      );
      const done = await quarantineMergedNotice({
        ...options,
        cwdProbe: process.platform === 'win32' ? undefined : idle,
      });
      assert.equal(done.kind, 'merged-quarantined');
      assert.equal(existsSync(path), false);
      assert.equal(readFileSync(join(done.archivePath, 'README.md'), 'utf8'), original);
      assert.equal((await quarantineMergedNotice(options)).archivePath, done.archivePath);
      git(f.repo, 'worktree', 'move', done.archivePath, path);
      assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), original);
      assert.equal((await quarantineMergedNotice(options)).reason, 'restored-worktree');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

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
