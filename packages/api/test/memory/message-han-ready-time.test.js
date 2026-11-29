import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { messageCjkPassageSource } from '../../dist/domains/memory/message-cjk-index-candidates.js';
import { maintainMessageHanBatch } from '../../dist/domains/memory/message-han-index.js';
import { startMessageHanMaintenance } from '../../dist/domains/memory/message-han-maintenance.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';

// Intercept the actual SQLite transaction boundaries without adding production hooks.
function interruptCommit(db, before, after) {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'transaction')
        return (work) => ({
          immediate() {
            const result = target
              .transaction(() => {
                const value = work();
                before();
                return value;
              })
              .immediate();
            after();
            return result;
          },
        });
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('a held commit cannot backdate a successful first observation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'han-ready-time-'));
  const file = join(root, 'fixture.sqlite');
  const writer = new Database(file);
  writer.pragma('journal_mode=WAL');
  writer.exec('CREATE TABLE evidence_passages(id INTEGER PRIMARY KEY,doc_anchor TEXT,passage_id TEXT,content TEXT)');
  const reader = new Database(file, { readonly: true });
  t.after(() => {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });
  let observedCommit;
  const result = maintainMessageHanBatch(
    interruptCommit(
      writer,
      () => {
        assert.equal(reader.prepare("SELECT 1 FROM sqlite_master WHERE name='message_han_progress'").get(), undefined);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
      },
      () => {
        assert.equal(reader.prepare('SELECT segments_at_ready FROM message_han_progress').pluck().get(), 0);
        observedCommit = Date.now();
      },
    ),
  );
  assert.equal(result.newlyReady, true);
  assert.ok(Date.parse(result.readyAt) >= observedCommit);
  assert.equal(reader.prepare('SELECT ready_at FROM message_han_progress').pluck().get(), result.readyAt);
});

test('only committed reader availability starts the window, including restart before the first log', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'han-ready-'));
  const file = join(root, 'fixture.sqlite');
  let store = new SqliteEvidenceStore(file),
    reader,
    stop;
  t.after(async () => {
    await stop?.();
    reader?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await store.initialize();
  let db = store.getDb();
  db.exec(
    "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES('thread-a','thread','active','a','2026-01-01')",
  );
  const put = db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES('thread-a',?,'上线','2026-01-01')",
  );
  db.transaction(() => {
    for (let i = 0; i < 8200; i++) put.run(`msg-${i}`);
  })();
  reader = new Database(file, { readonly: true, fileMustExist: true });
  const readPath = () =>
    messageCjkPassageSource(
      reader,
      1,
      { chinesePrefilter: ['上线'], indexNeedles: ['上线'] },
      { sql: "d.kind='thread' AND p.doc_anchor=?", params: ['thread-a'] },
    ).candidateSource;
  const stamp = () => reader.prepare('SELECT ready_at FROM message_han_progress').pluck().get();
  const reopen = async () => {
    store.close();
    store = new SqliteEvidenceStore(file);
    await store.initialize();
    db = store.getDb();
  };
  function runToLastCommit(before, after) {
    let finalBatch = false;
    const hooked = interruptCommit(
      db,
      () => {
        finalBatch = db.prepare('SELECT segments_at_ready IS NOT NULL FROM message_han_progress').pluck().get() === 1;
        if (finalBatch) before();
      },
      () => {
        if (finalBatch) after();
      },
    );
    for (let i = 0; i < 1000; i++) maintainMessageHanBatch(hooked);
    assert.fail('expected an interruption at the final commit');
  }
  const loss = new Error('simulated loss of the maintenance worker');
  const before = () => {
    assert.equal(readPath(), 'not_ready');
    assert.equal(stamp(), null);
  };
  assert.throws(
    () =>
      runToLastCommit(
        () => {
          before();
          throw loss;
        },
        () => {},
      ),
    (e) => e === loss,
  );
  await reopen();
  before();
  assert.throws(
    () =>
      runToLastCommit(before, () => {
        assert.equal(readPath(), 'bigram');
        assert.equal(stamp(), null, 'no post-commit observation was recorded yet');
        throw loss;
      }),
    (e) => e === loss,
  );
  const alreadyReadableAt = Date.now();
  await delay(20);
  await reopen();
  // Recover after the build commit; simulate losing its result again before the API logs it.
  const recovered = maintainMessageHanBatch(db);
  assert.ok(Date.parse(recovered.readyAt) >= alreadyReadableAt);
  assert.equal(recovered.newlyReady, true);
  assert.equal(stamp(), recovered.readyAt);
  await reopen();
  const rows = [];
  stop = startMessageHanMaintenance(store, { info: (fields, msg) => rows.push({ fields, msg }), warn() {} });
  const until = Date.now() + 6000;
  while (!rows.length && Date.now() < until) await delay(10);
  assert.deepEqual(rows, [
    { msg: 'Chinese bigram index already ready', fields: { readyAt: recovered.readyAt, segments: 8200 } },
  ]);
});
