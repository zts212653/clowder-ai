import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { createAutoDreamServices } from '../dist/domains/auto-dream/AutoDreamServices.js';

describe('createAutoDreamServices', () => {
  const tempRoots = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('keeps past owner-private diary reads and pending revisions when the collection is offline', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cat-cafe-auto-dream-'));
    tempRoots.push(dataDir);
    const initial = await createAutoDreamServices({ dataDir, privateUserId: ' owner-a ' });
    const diaryId = await seedDiary(initial.store, 0);
    initial.close();

    let projectAttempts = 0;
    const restarted = await createAutoDreamServices({
      dataDir,
      privateUserId: 'owner-a',
      diary: {
        async project() {
          projectAttempts++;
          return false;
        },
      },
    });
    try {
      assert.equal(projectAttempts, 1);
      assert.deepEqual(restarted.startupReconciliation, { projected: 0, removed: 0, failed: 0 });
      assert.equal((await restarted.store.getDiary('owner-a', diaryId)).bodyMarkdown, 'private diary body 0');
      assert.equal(await restarted.store.getDiary('owner-b', diaryId), null);
      assert.equal((await restarted.store.listProjectionCandidates('owner-a', 10)).length, 1);
    } finally {
      restarted.close();
    }
  });

  test('drains more than one projection batch on startup using the owner-bound port', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cat-cafe-auto-dream-reconcile-'));
    tempRoots.push(dataDir);
    const initial = await createAutoDreamServices({ dataDir, privateUserId: 'owner-a' });

    for (let index = 0; index < 101; index += 1) await seedDiary(initial.store, index);
    assert.equal((await initial.store.listProjectionCandidates('owner-a', 200)).length, 101);
    initial.close();

    const projected = new Set();
    const restarted = await createAutoDreamServices({
      dataDir,
      privateUserId: 'owner-a',
      diary: {
        async project(owner, diary) {
          assert.equal(owner, 'owner-a');
          assert.equal(diary.ownerUserId, owner);
          projected.add(diary.diaryId);
          return true;
        },
      },
    });
    try {
      assert.deepEqual(restarted.startupReconciliation, { projected: 101, removed: 0, failed: 0 });
      assert.equal(projected.size, 101);
      assert.equal((await restarted.store.listProjectionCandidates('owner-a', 200)).length, 0);
      await assert.rejects(restarted.projector.reconcile('owner-b'), /configured private owner/);
    } finally {
      restarted.close();
    }
  });
});

async function seedDiary(store, index) {
  const run = await store.beginRun({
    ownerUserId: 'owner-a',
    catId: 'codex-sol',
    threadId: 'thread-present-loop',
    taskId: `startup-reconcile-${index}`,
    firedAt: index + 1,
  });
  const settled = await store.settleRun(
    {
      kind: 'invocation',
      invocationId: `invocation-${index}`,
      userId: 'owner-a',
      catId: 'codex-sol',
      threadId: 'thread-present-loop',
    },
    {
      runId: run.run.runId,
      outcome: 'diary',
      diary: {
        entryKind: 'souvenir',
        traceKind: 'non_work',
        localDate: '2026-07-16',
        headline: `startup diary ${index}`,
        summary: '等待启动修复的私人日记。',
        bodyMarkdown: `private diary body ${index}`,
        provenance: [{ kind: 'thread_message', refId: `message-${index}` }],
      },
    },
  );
  return settled.diary.diaryId;
}
