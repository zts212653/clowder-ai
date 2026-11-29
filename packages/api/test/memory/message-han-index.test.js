import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lexicalMessagePassages } from '../../dist/domains/memory/message-passage-lexical.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';

test('building, maintained and pending Han postings preserve authorized literal membership and order', async (t) => {
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  t.after(() => store.close());
  const db = store.getDb();
  db.exec(
    "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES('thread-a','thread','active','a','2026-01-01'),('thread-b','thread','active','b','2026-01-01')",
  );
  const put = db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES(?,?,?,'2026-01-01')",
  );
  db.transaction(() => {
    for (let i = 0; i < 8200; i++) put.run('thread-a', 'msg-filler-' + i, '正文');
    put.run('thread-a', 'msg-a', '已上线，排队结束');
    put.run('thread-a', 'msg-b', '排队以后上线');
    put.run('thread-a', 'msg-c', '停\u0000星');
    put.run('thread-b', 'msg-hidden', '上线');
  })();
  const grants = new Set(['thread-a']);
  let searchPath;
  const read = (q, sort = 'relevance', pool = 100) =>
    lexicalMessagePassages(
      db,
      q,
      {
        sort,
        dateTo: '2026-12-01',
        onCjkRead: (row) => {
          searchPath = row.candidateSource;
        },
      },
      grants,
      pool,
    );
  const queries = ['上线 排队', '星', 'A上线', '甲 乙 丙 丁 星', '上线\ud800'];
  const before = queries.map((q) => [read(q), read(q, 'time', 1)]);
  assert.equal(searchPath, 'not_ready');
  const { maintainMessageHanBatch } = await import('../../dist/domains/memory/message-han-index.js');
  const first = maintainMessageHanBatch(db);
  assert.equal(first.readyAt, null);
  assert.deepEqual(read(queries[0]), before[0][0]);
  assert.equal(searchPath, 'not_ready');
  let batch = first;
  for (let i = 0; i < 600 && !batch.readyAt; i++) batch = maintainMessageHanBatch(db);
  assert.ok(Number.isFinite(Date.parse(batch.readyAt)));
  assert.equal(batch.segments, 8204);
  for (const [i, q] of queries.entries()) {
    assert.deepEqual([read(q), read(q, 'time', 1)], before[i], q);
    assert.equal(searchPath, 'bigram');
  }
  db.prepare("UPDATE evidence_passages SET content='现在改为开工' WHERE passage_id='msg-a'").run();
  db.prepare("DELETE FROM evidence_passages WHERE passage_id='msg-b'").run();
  put.run('thread-a', 'msg-new', '刚刚开工');
  const expectEdits = () => {
    assert.deepEqual(read('上线'), []);
    assert.deepEqual(
      read('开工')
        .map((row) => row.passageId)
        .sort(),
      ['msg-a', 'msg-new'],
    );
  };
  expectEdits();
  batch = maintainMessageHanBatch(db);
  expectEdits();
  assert.equal(batch.newlyReady, false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM message_han_pending').get().n, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM message_han_postings WHERE message_han_postings MATCH 'b4e0ax7ebf'").get().n,
    1,
  );
  // An implicit REPLACE delete does not necessarily fire SQLite's AFTER DELETE trigger.
  const oldId = db.prepare("SELECT id FROM evidence_passages WHERE passage_id='msg-a'").pluck().get();
  db.prepare(
    "INSERT OR REPLACE INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES('thread-a','msg-a','已换班','2026-01-01')",
  ).run();
  maintainMessageHanBatch(db);
  assert.ok(
    !db
      .prepare("SELECT rowid FROM message_han_postings WHERE message_han_postings MATCH 'b5f00x5de5'")
      .pluck()
      .all()
      .includes(oldId),
  );
  // The normal index builder revisits unchanged sources using a conditional upsert.
  db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES('thread-a','msg-a','已换班','2026-01-01') ON CONFLICT(doc_anchor,passage_id) DO UPDATE SET content=excluded.content WHERE evidence_passages.content IS NOT excluded.content",
  ).run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM message_han_pending').get().n, 0);
});
