import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { AutoDreamStore } from '../dist/domains/auto-dream/AutoDreamStore.js';
import { DiaryEvidenceProjector } from '../dist/domains/auto-dream/DiaryEvidenceProjector.js';

const OWNER = 'owner-a';
const CAT = 'codex-sol';
const THREAD = 'thread-present-loop';

describe('DiaryEvidenceProjector', () => {
  let productStore;
  let projected, port;

  beforeEach(async () => {
    productStore = new AutoDreamStore(':memory:');
    projected = new Map();
    port = {
      async project(ownerUserId, diary) {
        assert.equal(ownerUserId, OWNER);
        assert.equal(diary.ownerUserId, OWNER);
        if (diary.status === 'archived' || diary.sealedAt !== undefined) projected.delete(diary.diaryId);
        else projected.set(diary.diaryId, diary);
        return true;
      },
    };
    await productStore.initialize();
  });

  afterEach(() => {
    productStore.close();
  });

  async function writeDiary(bodyMarkdown = '我在窗边看见一只荧光海豚游过去，暗号 PHOSPHOR_DOLPHIN。') {
    const begun = await productStore.beginRun({
      ownerUserId: OWNER,
      catId: CAT,
      threadId: THREAD,
      taskId: `present-loop-${Date.now()}-${Math.random()}`,
      firedAt: Date.now(),
    });
    return productStore.settleRun(
      {
        kind: 'invocation',
        invocationId: `inv-${Math.random()}`,
        userId: OWNER,
        catId: CAT,
        threadId: THREAD,
      },
      {
        runId: begun.run.runId,
        outcome: 'diary',
        diary: {
          entryKind: 'souvenir',
          traceKind: 'non_work',
          localDate: '2026-07-16',
          headline: '窗边的访客',
          summary: '这是某天的现场记录。',
          bodyMarkdown,
          provenance: [
            {
              kind: 'thread_message',
              refId: 'message:source',
              threadId: THREAD,
              messageId: 'message-source',
            },
          ],
        },
      },
    );
  }

  test('passes raw diary content and coordinates only with its owner and acknowledges the revision', async () => {
    const settled = await writeDiary();
    const projector = new DiaryEvidenceProjector(productStore, port, OWNER);
    const result = await projector.reconcile(OWNER);
    assert.deepEqual(result, { projected: 1, removed: 0, failed: 0 });
    const candidate = projected.get(settled.diary.diaryId);
    assert.equal(candidate.revision, settled.diary.revision);
    assert.match(candidate.bodyMarkdown, /PHOSPHOR_DOLPHIN/);
    assert.equal(candidate.provenance[0].messageId, 'message-source');
    assert.equal((await productStore.listProjectionCandidates(OWNER)).length, 0);
  });

  test('keeps the product diary canonical across an index crash and repairs it on retry', async () => {
    const settled = await writeDiary('只有产品表先写成功。');
    const failingPort = {
      async project() {
        throw new Error('synthetic index crash');
      },
    };

    const failed = await new DiaryEvidenceProjector(productStore, failingPort, OWNER).reconcile(OWNER);
    assert.deepEqual(failed, { projected: 0, removed: 0, failed: 1 });
    assert.equal((await productStore.getDiary(OWNER, settled.diary.diaryId))?.status, 'published');
    assert.equal((await productStore.listProjectionCandidates(OWNER)).length, 1);

    const repaired = await new DiaryEvidenceProjector(productStore, port, OWNER).reconcile(OWNER);
    assert.deepEqual(repaired, { projected: 1, removed: 0, failed: 0 });
    assert.equal((await productStore.listProjectionCandidates(OWNER)).length, 0);
  });

  test('removes an archived diary projection without deleting the product artifact', async () => {
    const settled = await writeDiary();
    const projector = new DiaryEvidenceProjector(productStore, port, OWNER);
    await projector.reconcile(OWNER);
    await productStore.archiveDiary(OWNER, settled.diary.diaryId);

    const result = await projector.reconcile(OWNER);
    assert.deepEqual(result, { projected: 0, removed: 1, failed: 0 });
    assert.equal(projected.has(settled.diary.diaryId), false);
    assert.equal((await productStore.getDiary(OWNER, settled.diary.diaryId))?.status, 'archived');
  });

  test('fails closed before projecting a different owner into the configured private collection', async () => {
    const projector = new DiaryEvidenceProjector(productStore, port, OWNER);
    await assert.rejects(() => projector.reconcile('owner-b'), /configured private owner/);
  });
});
