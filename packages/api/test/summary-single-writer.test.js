import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { SqliteEvidenceStore } from '../dist/domains/memory/SqliteEvidenceStore.js';
import { processThread } from '../dist/domains/memory/SummaryCompactionTask.js';
import {
  commitSummaryProjection,
  commitSummaryProjectionThrough,
  readRecallSuppressionFence,
} from '../dist/domains/memory/summary-compaction-effects.js';

it('delegates a compaction projection to the installed writer without host writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cat-cafe-summary-writer-'));
  const store = new SqliteEvidenceStore(join(dir, 'evidence.sqlite'));
  await store.initialize();
  const db = store.getDb();
  try {
    const tid = 'summary-writer-thread';
    const at = new Date().toISOString();
    const anchor = `thread-${tid}`;
    db.prepare(
      "INSERT INTO evidence_docs(anchor,kind,status,title,summary,updated_at) VALUES (?,'thread','active',?,?,?)",
    ).run(anchor, 'title', 'older summary', at);
    db.prepare('INSERT INTO summary_state(thread_id) VALUES (?)').run(tid);
    const input = {
      threadId: tid,
      lastMessageId: 'msg-1',
      now: at,
      result: {
        segments: [
          {
            summary: 'new summary',
            topicKey: 'k',
            topicLabel: 'L',
            boundaryReason: 'b',
            boundaryConfidence: 'high',
            fromMessageId: 'msg-1',
            toMessageId: 'msg-1',
            messageCount: 1,
          },
        ],
      },
      mergedSummary: 'new summary',
      totalTokens: 3,
      suppressionFence: readRecallSuppressionFence(db, tid),
      expectedSummary: 'older summary',
      processedMessages: [],
      pendingMessages: [],
    };
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    let payload;
    const writer = async (value) => {
      payload = value;
      return true;
    };
    assert.equal(await commitSummaryProjectionThrough({ db }, writer, input), true);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
    assert.equal(payload.cursor, 'msg-1');
    assert.equal(payload.expectedWatermark, null);
    assert.equal(payload.fence.preparedCount, 0);
    assert.equal(payload.expectedSummary, 'older summary');
    assert.deepEqual(
      payload.segments.map((segment) => segment.summary),
      ['new summary'],
    );
    assert.equal(payload.curationState, null);

    await assert.doesNotReject(async () => {
      assert.equal(
        await processThread(
          { thread_id: tid },
          {
            db,
            enabled: () => true,
            summaryWriter: { available: () => false },
            curation: {
              reconcilePendingInput: () => assert.fail('offline curation must wait before loading input'),
            },
          },
          {},
        ),
        false,
      );
    });
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);

    // The standalone helper remains available to local database callers.
    assert.equal(commitSummaryProjection({ db }, input), true);
    assert.equal(db.prepare('SELECT summary FROM evidence_docs WHERE anchor=?').get(anchor).summary, 'new summary');
    assert.equal(db.prepare('SELECT count(*) AS n FROM summary_segments WHERE thread_id=?').get(tid).n, 1);
    assert.ok(db.prepare('SELECT total_changes() AS n').get().n > before);
  } finally {
    store.close();
  }
});
