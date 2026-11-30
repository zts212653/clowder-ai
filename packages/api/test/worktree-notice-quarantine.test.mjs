import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fixture, git } from '../../../scripts/lib/worktree-finish-fixture.mjs';
import { mergedNoticeKey } from '../../../scripts/lib/worktree-merged-notices.mjs';
import { moveToQuarantine, quarantineRoot } from '../../../scripts/lib/worktree-quarantine.mjs';
import { selectedWorktreeRoots } from '../src/infrastructure/worktrees/managed-worktree-repos.ts';
import { WorktreeNoticeService } from '../src/infrastructure/worktrees/WorktreeNoticeService.ts';
import { worktreeNoticeQueryEnv as queryEnv } from './helpers/worktree-notice-cli-fixture.mjs';

test('only an explicit and current directory selection from the current account admits a repo', () => {
  const source = { kind: 'directory-selection' };
  const op = { userId: 'A', rootId: 'id', root: '/repo', expectedEpoch: 0, source };
  const state = { roots: [{ id: 'id', path: '/repo' }], operations: [op], rootEpochs: { id: 1 } };
  assert.deepEqual(selectedWorktreeRoots('A', state), ['/repo']);
  assert.deepEqual(selectedWorktreeRoots('B', state), []);
  assert.deepEqual(selectedWorktreeRoots('A', { ...state, rootEpochs: { id: 3 } }), []);
  assert.deepEqual(selectedWorktreeRoots('A', { ...state, roots: [] }), []);
  assert.deepEqual(
    selectedWorktreeRoots('A', {
      ...state,
      operations: [{ ...op, source: { kind: 'absolute-file', path: '/repo/file' } }],
    }),
    [],
  );
});

test('the real service checks current owner state for the worker and never queues a removal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notice-quarantine-'));
  try {
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    const notice = {
      version: 1,
      key: `worktree:${'a'.repeat(64)}`,
      kind: 'merged-unfinished',
      threadId: 'thread_test',
      userId: 'A',
      owner: 'agent',
      path: join(root, 'repo'),
      sourceRef: 'pr:zts212653/clowder-ai#42',
      head: 'c'.repeat(40),
    };
    writeFileSync(
      join(scripts, 'worktree-retire-merged.mjs'),
      `const outcome = process.argv[2] === '--reconcile'
        ? { reconciled: 0, warnings: [] }
        : ${JSON.stringify({
          ...notice,
          state: 'released',
          storageDisposition: 'removed',
          mergedPr: notice.sourceRef,
          archivePath: join(root, 'archive'),
          restore: 'fixture-restore',
        })};
      console.log(JSON.stringify(outcome));`,
    );
    const inventory = { version: 1, notices: [notice], unroutable: [], unknownPrQueries: [] };
    writeFileSync(
      join(scripts, 'worktree-inventory.mjs'),
      `console.log(${JSON.stringify(JSON.stringify(inventory))});`,
    );
    writeFileSync(
      join(scripts, 'worktree-notice-quarantine.mjs'),
      `import { parentPort } from 'node:worker_threads';
      let count=0; parentPort.on('message',state=>{if(++count===1){parentPort.postMessage({type:'owner-state'});return;}
      parentPort.postMessage({type:'result',result:{reason:state.pinned?'owner-pinned':'unexpected'}});parentPort.close();});
      parentPort.postMessage({type:'owner-state'});`,
    );
    const delivered = [];
    let reads = 0;
    const options = {
      repoRoot: root,
      scriptRoot: root,
      ownerUserId: 'A',
      quarantineUserId: 'A',
      repoRoots: async () => [root, root],
      getThread: async () => ({ createdBy: 'A' }),
      isOwnerAvailable: () => true,
      warn: (m) => {
        throw Error(m);
      },
      readOwnerState: async () => ({ owned: true, pinned: ++reads === 2, working: false }),
      deliver: async (msg) => {
        delivered.push(msg);
        return 'message';
      },
    };
    assert.equal(await new WorktreeNoticeService(options).sweep(), 0);
    assert.equal(reads, 2);
    assert.deepEqual(delivered, [], 'a pinned checkout does not wake its owner or add a repetitive warning');
    assert.equal(await new WorktreeNoticeService({ ...options, ownerUserId: 'B' }).sweep(), 0);
    assert.equal(await new WorktreeNoticeService({ ...options, repoRoots: async () => [] }).sweep(), 0);
    assert.equal(reads, 2);
    assert.equal(await new WorktreeNoticeService({ ...options, quarantineUserId: 'B' }).sweep(), 1);
    assert.equal(delivered[0].source.meta.worktreeNotice.kind, 'merged-removed');
    assert.equal(delivered[0].targetCatId, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'the default periodic service archives originals and releases rebuildable dependencies',
  { skip: process.platform === 'win32' },
  async () => {
    const f = fixture();
    try {
      const path = f.make('default-archive');
      const head = git(path, 'rev-parse', 'HEAD').trim();
      const userId = 'owner-user';
      const threadId = 'thread_original';
      const sourceRef = 'pr:fixture/repo#42';
      const origin = { threadId, userId, sourceRef, role: 'review' };
      git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
      const original = 'PRIVATE_FIXTURE_VALUE=local-only\n';
      writeFileSync(join(path, '.env.local'), original);
      mkdirSync(join(path, 'node_modules'));
      writeFileSync(join(path, 'node_modules', 'rebuildable.txt'), 'cache');
      const delivered = [];
      const env = queryEnv(f, head);
      const service = new WorktreeNoticeService({
        repoRoot: f.repo,
        scriptRoot: resolve('../..'),
        queryEnv: env,
        ownerUserId: userId,
        getThread: async () => ({ createdBy: userId }),
        readOwnerState: async () => ({ owned: true, pinned: false, working: false }),
        isOwnerAvailable: () => true,
        deliver: async (message) => {
          delivered.push(message);
          return 'message';
        },
        warn() {},
      });
      await service.sweep();
      const [message] = delivered;
      const notice = message?.source.meta.worktreeNotice;
      assert.equal(notice?.kind, 'merged-removed');
      assert.equal(existsSync(path), false);
      assert.equal(readFileSync(join(notice.archivePath, 'files', '.env.local'), 'utf8'), original);
      assert.equal(existsSync(join(notice.archivePath, 'files', 'node_modules')), false);
      assert.equal(message.targetCatId, undefined);

      const restored = f.make('previously-restored');
      const owner = 'codex61-sol';
      git(restored, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
      const born = git(restored, 'config', '--worktree', '--get', 'catcafe.lifecycle.createdat').trim();
      const key = mergedNoticeKey(f.repo, restored, head, owner, sourceRef, head, born);
      const moved = moveToQuarantine({
        repo: f.repo,
        root: quarantineRoot(dirname(f.repo)),
        entry: {
          path: restored,
          name: 'previously-restored',
          registered: true,
          kind: 'worktree',
          notice: { ...origin, path: restored, head, owner, key },
        },
      });
      git(f.repo, 'worktree', 'move', moved, restored);
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              resolve('../../scripts/worktree-retire-merged.mjs'),
              f.repo,
              restored,
              head,
              sourceRef,
              threadId,
              userId,
              owner,
              key,
            ],
            { env: { ...process.env, ...env }, stdio: 'pipe' },
          ),
        /restored-worktree/,
      );
      assert.equal(git(restored, 'rev-parse', 'HEAD').trim(), head);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
