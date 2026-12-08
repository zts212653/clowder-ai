import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { MemoryEventOutbox } from '../../dist/domains/memory/memory-event-outbox.js';

test('committed event intents survive an unavailable writer and a lost acknowledgement', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-event-outbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'scheduler.sqlite');
  const magic = {
    kind: 'magic_word',
    owner: 'owner',
    event: {
      type: 'test',
      trigger: 'human_brake',
      cat: 'test-cat',
      threadId: 'source-thread',
      messageId: 'source-message',
      timestamp: 17,
      cognitiveTransition: 'user_brake',
      relatedHarness: null,
      confidence: 'high',
    },
  };
  const recall = {
    kind: 'recall',
    arguments: [{ userId: 'owner', threadId: 'source-thread', invocationId: 'invocation' }, [{ recallId: 'recall' }]],
  };
  const errors = [];
  let db = new Database(path);
  let outbox = new MemoryEventOutbox(db, (error) => errors.push(error.message));
  const count = () => db.prepare('SELECT COUNT(*) FROM memory_event_outbox').pluck().get();
  outbox.enqueue(magic);
  outbox.enqueue(magic);
  outbox.enqueue(recall);
  assert.equal(count(), 2);
  outbox.start(async () => {
    throw new Error('worker unavailable before delivery');
  });
  await outbox.flush();
  assert.equal(count(), 2);
  await outbox.close();
  db.close();

  db = new Database(path);
  outbox = new MemoryEventOutbox(db, (error) => errors.push(error.message));
  const receipts = new Map();
  try {
    outbox.start(async (intent) => {
      const replayed = receipts.has(intent.kind);
      receipts.set(intent.kind, intent);
      if (intent.kind === 'magic_word' && !replayed) throw new Error('worker committed but reply was lost');
    });
    await outbox.flush();
    assert.equal(count(), 1);
    await outbox.flush();
    assert.equal(count(), 0);
    assert.deepEqual([...receipts.values()], [magic, recall]);
    assert.deepEqual(errors, [
      'worker unavailable before delivery',
      'worker unavailable before delivery',
      'worker committed but reply was lost',
    ]);
  } finally {
    await outbox.close();
    db.close();
  }
});
