import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startMessageHanMaintenance } from '../../dist/domains/memory/message-han-maintenance.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';

async function until(check) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('background index did not reach the expected state');
}

test('a file-backed primary yields to a foreground write, resumes after reopen and reports the committed ready time', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'han-maintenance-'));
  let store = new SqliteEvidenceStore(join(directory, 'messages.sqlite'));
  let stop;
  t.after(async () => {
    await stop?.();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await store.initialize();
  let db = store.getDb();
  db.exec(
    "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES('thread-a','thread','active','a','2026-01-01')",
  );
  const put = db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES('thread-a',?,?,'2026-01-01')",
  );
  db.transaction(() => {
    for (let i = 0; i < 800; i++) put.run(`msg-${i}`, '两字词上线');
  })();
  const events = [];
  const log = {
    info(fields, msg) {
      events.push({ fields, msg });
    },
    warn() {},
  };
  stop = startMessageHanMaintenance(store, log);
  const state = () => db.prepare('SELECT cursor, ready_at, segments_at_ready FROM message_han_progress').get();
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_han_progress'").get(), undefined);
  await until(
    () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_han_progress'").get() && state().cursor > 0,
  );
  await store.runExclusive(() => {
    assert.equal(state().ready_at, null);
    put.run('msg-late', '新加入的星');
    db.prepare("DELETE FROM evidence_passages WHERE passage_id='msg-0'").run();
    db.prepare("UPDATE evidence_passages SET content='改为月亮' WHERE passage_id='msg-1'").run();
  });
  await stop();
  const cursor = state().cursor;
  store.close();
  store = new SqliteEvidenceStore(join(directory, 'messages.sqlite'));
  await store.initialize();
  db = store.getDb();
  assert.equal(state().cursor, cursor);
  stop = startMessageHanMaintenance(store, log);
  await until(() => events.length > 0);
  const ready = state();
  assert.ok(Number.isFinite(Date.parse(ready.ready_at)));
  assert.equal(ready.segments_at_ready, 800);
  assert.deepEqual(events, [{ msg: 'Chinese bigram index ready', fields: { readyAt: ready.ready_at, segments: 800 } }]);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM message_han_postings WHERE message_han_postings MATCH 'b4e0ax7ebf'").get().n,
    798,
  );
  db.prepare("DELETE FROM evidence_passages WHERE passage_id='msg-late'").run();
  await until(() => !db.prepare('SELECT 1 FROM message_han_pending LIMIT 1').get());
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM message_han_postings WHERE message_han_postings MATCH 'u661f'").get().n,
    0,
  );
  await stop();
  stop = startMessageHanMaintenance(store, log);
  await until(() => events.length === 2);
  assert.deepEqual(events[1], { msg: 'Chinese bigram index already ready', fields: events[0].fields });
});
