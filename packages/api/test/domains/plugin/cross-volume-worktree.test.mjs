import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, git } from '../../../../../scripts/lib/worktree-finish-fixture.mjs';
import {
  actOnRegisteredQuarantine,
  readQuarantineRecords,
  registeredGitDirectory,
} from '../../../../../scripts/lib/worktree-quarantine.mjs';

const crossVolume = process.env.CLOWDER_TEST_CROSS_VOLUME_ROOT;

for (const scenario of ['clean', 'destination-exists', 'dirty-source', 'same-volume-destination-exists']) {
  test(
    `registered worktree restore: ${scenario}`,
    {
      skip: process.platform !== 'win32' || !crossVolume,
    },
    async (t) => {
      const f = fixture();
      const root = mkdtempSync(join(scenario.startsWith('same-volume') ? f.root : crossVolume, 'quarantine-'));
      t.after(() => {
        rmSync(root, { recursive: true, force: true });
        rmSync(f.root, { recursive: true, force: true });
      });
      assert.equal(statSync(f.root).dev === statSync(root).dev, scenario.startsWith('same-volume'));
      const original = f.make('windows-restore');
      const head = git(original, 'rev-parse', 'HEAD').trim();
      const gitDir = registeredGitDirectory(original);
      const quarantine = join(root, 'copy', 'windows-restore');
      mkdirSync(join(root, 'copy'));
      cpSync(original, quarantine, { recursive: true, verbatimSymlinks: true });
      rmSync(original, { recursive: true });
      git(f.repo, 'worktree', 'repair', quarantine);
      assert.equal(registeredGitDirectory(quarantine), gitDir);
      if (scenario.endsWith('destination-exists')) {
        mkdirSync(original);
        writeFileSync(join(original, 'untouched'), 'existing destination\n');
      }
      if (scenario === 'dirty-source') writeFileSync(join(quarantine, 'README.md'), 'dirty\n');
      const rows = {
        at: new Date().toISOString(),
        action: 'quarantine',
        txn: randomUUID(),
        from: original,
        to: quarantine,
        gitDir,
        repo: f.repo,
        notice: { userId: 'test-owner', head },
      };
      const ledger = join(root, 'ledger.jsonl');
      writeFileSync(ledger, ['pending', 'done'].map((state) => JSON.stringify({ ...rows, state })).join('\n') + '\n');
      const record = readQuarantineRecords(root, { details: true }).get(quarantine);
      const restored = await actOnRegisteredQuarantine({
        repo: f.repo,
        root,
        record,
        userId: 'test-owner',
        action: 'restore',
        validate: async () => ({}),
      });
      const last = JSON.parse(readFileSync(ledger, 'utf8').trimEnd().split('\n').at(-1));
      if (scenario === 'clean') {
        assert.deepEqual(restored, { state: 'restored' });
        assert.equal(last.state, 'done');
        assert.equal(existsSync(quarantine), false);
        assert.equal(registeredGitDirectory(original), gitDir);
        assert.equal(git(original, 'rev-parse', 'HEAD').trim(), head);
        assert.equal(git(original, 'status', '--porcelain'), '');
        assert.equal(readFileSync(join(original, 'README.md'), 'utf8').trim(), 'original');
      } else {
        assert.deepEqual(restored, { reason: 'git-refused' });
        assert.equal(last.state, 'aborted');
        assert.equal(registeredGitDirectory(quarantine), gitDir);
        assert.match(git(f.repo, 'worktree', 'list', '--porcelain'), /quarantine-/);
        assert.equal(
          readFileSync(join(quarantine, 'README.md'), 'utf8').trim(),
          scenario === 'dirty-source' ? 'dirty' : 'original',
        );
        if (scenario.endsWith('destination-exists')) {
          assert.equal(readFileSync(join(original, 'untouched'), 'utf8'), 'existing destination\n');
        } else {
          assert.equal(existsSync(original), false);
        }
      }
    },
  );
}
