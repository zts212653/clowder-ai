import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { selectedWorktreeRoots } from '../src/infrastructure/worktrees/managed-worktree-repos.ts';
import { WorktreeNoticeService } from '../src/infrastructure/worktrees/WorktreeNoticeService.ts';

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
      'if(process.argv[2]!=="--reconcile") throw Error("automatic removal attempted"); console.log(JSON.stringify({reconciled:0,warnings:[]}));',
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
