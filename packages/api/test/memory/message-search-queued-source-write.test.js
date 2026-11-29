import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { IndexBuilder } from '../../dist/domains/memory/IndexBuilder.js';
import { MemoryEmbeddingLifecycle } from '../../dist/domains/memory/MemoryEmbeddingLifecycle.js';
import { runMemoryRead } from '../../dist/domains/memory/MemoryProcess.js';
import { openVectorGeneration } from '../../dist/domains/memory/open-vector-generation.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { reconcileGenerationInvalidations } from '../../dist/domains/memory/vector-generation-invalidation.js';
import { vectorGenerationTables } from '../../dist/domains/memory/vector-generation-tables.js';
import { cohortFixture, model } from './g0-ready-tail-fixture.js';

async function readyMessageStore(t) {
  const f = await cohortFixture(t, { stores: 2 });
  const { lifecycle } = f.boot();
  assert.equal((await lifecycle.activate('on', { rebuildLegacyModel: model.modelId })).ok, true);
  const writer = f.store.getDb();
  await f.store.upsert([
    { anchor: 'thread-fixture', kind: 'thread', status: 'active', title: 'piano', updatedAt: '2026-11-23' },
  ]);
  const insert = writer.prepare(
    'INSERT INTO evidence_passages(doc_anchor, passage_id, content, created_at) VALUES(?,?,?,?)',
  );
  insert.run('thread-fixture', 'msg-stable', 'piano', '2026-11-23');
  insert.run('thread-fixture', 'msg-gone', 'nocturne withdrawn', '2026-11-23');
  insert.run('thread-fixture', 'msg-edited', 'nocturne old', '2026-11-23');
  await lifecycle.catchUpAfterReady();
  const options = { visibleThreadIds: ['fixture'], mode: 'hybrid' };
  const before = await f.store.searchMessagePassages('nocturne', options);
  assert.equal(before.meta.effectiveMode, 'hybrid');
  assert(before.passages.some((row) => row.messageId === 'gone'));
  return { f, writer, insert, options };
}

async function withBusyReaders(f, action) {
  // These file-backed document searches occupy the very same two readers but
  // use a separate database; the test's write cannot retire the blockers.
  const occupied = Promise.withResolvers();
  const release = Promise.withResolvers();
  let entered = 0;
  f.hooks.duringProbe = async () => {
    if (entered >= 2) return;
    if (++entered === 2) occupied.resolve();
    await release.promise;
  };
  const blockers = Promise.all([f.byVector(f.stores[1]), f.byVector(f.stores[1])]);
  try {
    await Promise.race([occupied.promise, blockers.then(() => assert.fail('readers did not reach the probe'))]);
    await action(release.resolve);
  } finally {
    release.resolve();
    await blockers;
    delete f.hooks.duringProbe;
  }
}

test('cancellation and the absolute deadline during the dispatch check both stop before IPC', async (t) => {
  const sentinel = 'queued-cancel-dispatch-witness';
  const controller = new AbortController();
  const reason = new Error('owner cancelled before IPC');
  const originalSpawn = ChildProcess.prototype.spawn;
  let sent = 0;
  let observedJobs = 0;
  // On Node, fork installs send on each instance while spawning it.
  t.mock.method(ChildProcess.prototype, 'spawn', function (...args) {
    const result = originalSpawn.apply(this, args);
    if (typeof this.send === 'function') {
      const originalSend = this.send;
      t.mock.method(this, 'send', function (message, ...rest) {
        if (message?.type === 'run') observedJobs++;
        if (message?.type === 'run' && message.job.query === sentinel) sent++;
        return originalSend.call(this, message, ...rest);
      });
    }
    return result;
  });
  const { f } = await readyMessageStore(t);
  await withBusyReaders(f, async (release) => {
    const pending = runMemoryRead(
      {
        kind: 'message-search',
        dbPath: f.store.getDb().name,
        query: sentinel,
        options: { mode: 'hybrid', visibleThreadIds: ['fixture'] },
        flags: {},
      },
      {
        signal: controller.signal,
        deadlineAt: Date.now() + 15000,
        prepareQueuedRefresh: () => () => {
          controller.abort(reason);
          return false;
        },
      },
    );
    const rejection = assert.rejects(pending, (e) => e === reason);
    release();
    await rejection;
    assert(observedJobs > 0, 'the witness covered real worker IPC');
    assert.equal(sent, 0);
  });
  await withBusyReaders(f, async (release) => {
    const deadlineAt = Date.now() + 500;
    let reachedCheck = false;
    const pending = runMemoryRead(
      {
        kind: 'message-search',
        dbPath: f.store.getDb().name,
        query: sentinel,
        options: { mode: 'hybrid', visibleThreadIds: ['fixture'] },
        flags: {},
      },
      {
        deadlineAt,
        prepareQueuedRefresh: () => () => {
          reachedCheck = true;
          // A synchronous metadata read can straddle the deadline before the timer gets a turn.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, deadlineAt - Date.now()) + 5);
          return false;
        },
      },
    );
    const rejection = assert.rejects(pending, (e) => e.stopReason === 'deadline_exceeded');
    release();
    await rejection;
    assert.equal(reachedCheck, true);
    assert.equal(sent, 0);
  });
});

test('a queued message search reads the committed sources on its first worker execution', async (t) => {
  const { f, writer, insert, options } = await readyMessageStore(t);
  await withBusyReaders(f, async (release) => {
    const snapshots = [];
    const queued = f.store.searchMessagePassages('nocturne', {
      ...options,
      onReadSnapshot(snapshot) {
        if (snapshot.outcome !== 'pending') snapshots.push(snapshot);
      },
    });
    await setImmediate();
    writer.transaction(() => {
      writer.prepare("DELETE FROM evidence_passages WHERE passage_id='msg-gone'").run();
      writer.prepare("UPDATE evidence_passages SET content='nocturne revised' WHERE passage_id='msg-edited'").run();
      insert.run('thread-fixture', 'msg-new', 'nocturne arrived', '2026-11-23');
    })();
    release();
    const result = await queued;
    const fresh = await f.store.searchMessagePassages('nocturne', options);
    assert.equal(result.meta.effectiveMode, 'hybrid');
    assert.deepEqual(result.passages, fresh.passages);
    assert(result.passages.some((row) => row.messageId === 'new'));
    assert(!result.passages.some((row) => row.messageId === 'gone'));
    assert.equal(snapshots.length, 1, 'a source committed before dispatch cannot retire an unstarted read');
    assert.equal(snapshots[0].sourceRefreshedBeforeDispatch, true);
  });
});

test('a quarantine lifted during a queue wait cannot rebind a borrowed message search', async (t) => {
  const { f, options, writer } = await readyMessageStore(t);
  await withBusyReaders(f, async (release) => {
    const reads = [];
    const query = f.store.searchMessagePassages('nocturne', {
      ...options,
      onReadSnapshot: (s) => {
        if (s.outcome !== 'pending') reads.push(s);
      },
    });
    await setImmediate();
    f.quarantineFromAnotherConnection();
    reconcileGenerationInvalidations(writer, vectorGenerationTables('g0'));
    release();
    const result = await query;
    assert.equal(result.meta.effectiveMode, 'lexical');
    assert(reads.every((s) => s.sourceRefreshedBeforeDispatch !== true));
  });
});

test('a source write after dispatch still retires a search whose queued cut was refreshed', async (t) => {
  const { f, writer, options, insert } = await readyMessageStore(t);
  await withBusyReaders(f, async (release) => {
    const reads = [];
    let removed = false;
    const query = f.store.searchMessagePassages('nocturne', {
      ...options,
      onReadSnapshot: (s) => {
        if (s.outcome !== 'pending') reads.push(s);
        else if (!removed && s.timings.vectorsStarted) {
          removed = true;
          writer.prepare("DELETE FROM evidence_passages WHERE passage_id='msg-gone'").run();
        }
      },
    });
    await setImmediate();
    insert.run('thread-fixture', 'msg-queued', 'nocturne queued', '2026-11-23');
    release();
    const result = await query;
    assert.equal(removed, true);
    assert.equal(result.meta.effectiveMode, 'hybrid');
    assert.equal(reads[0].sourceRefreshedBeforeDispatch, true);
    assert.equal(reads.length, 2);
    assert(!result.passages.some((row) => row.messageId === 'gone'));
    assert.deepEqual(result.passages, (await f.store.searchMessagePassages('nocturne', options)).passages);
  });
});

test('a new generation admits its first healthy source write from both implicit and explicit epoch zero', async (t) => {
  const blockers = await readyMessageStore(t);
  const directory = mkdtempSync(join(tmpdir(), 'first-queued-source-'));
  const targets = [];
  t.after(() => {
    for (const target of targets) {
      target.lifecycle.deactivate();
      target.store.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const options = { visibleThreadIds: ['fresh'], mode: 'hybrid' };
  for (const explicit of [false, true]) {
    const store = new SqliteEvidenceStore(join(directory, explicit ? 'explicit.sqlite' : 'implicit.sqlite'));
    await store.initialize();
    await store.upsert([
      { anchor: 'thread-fresh', kind: 'thread', status: 'active', title: 'piano', updatedAt: '2026-11-23' },
    ]);
    const db = store.getDb();
    const insert = db.prepare(
      "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES('thread-fresh',?,?,'2026-11-23')",
    );
    insert.run('msg-old', 'piano');
    const backend = openVectorGeneration(db, model, { create: true });
    backend.vectorStore.initMeta(model);
    backend.passageVectorStore.upsert(JSON.stringify(['thread-fresh', 'msg-old']), Float32Array.of(1, 0, 0, 0));
    const provider = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      isReady: () => true,
      getModelInfo: () => model,
      embed: async (texts) => texts.map(() => Float32Array.of(1, 0, 0, 0)),
      dispose() {},
    };
    const lifecycle = new MemoryEmbeddingLifecycle(
      store,
      new IndexBuilder(store, '/unused'),
      {
        embedMode: 'on',
        embedModel: model.modelId,
        embedModelRev: model.modelRev,
        embedDim: model.dim,
        embedTimeoutMs: 1000,
        maxModelMemMb: 32,
      },
      { createEmbeddingService: () => provider },
    );
    targets.push({ store, lifecycle, insert, reads: [] });
    assert.equal((await lifecycle.activate('on')).ok, true);
    assert.equal(db.prepare("SELECT value FROM embedding_meta WHERE key='vector_invalidation_epoch'").get(), undefined);
    if (explicit) db.prepare("INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','0')").run();
    assert((await store.searchMessagePassages('nocturne', options)).passages.some((p) => p.messageId === 'old'));
  }
  await withBusyReaders(blockers.f, async (release) => {
    const pending = targets.map(({ store, reads }) =>
      store.searchMessagePassages('nocturne', {
        ...options,
        onReadSnapshot: (s) => {
          if (s.outcome !== 'pending') reads.push(s);
        },
      }),
    );
    await setImmediate();
    for (const target of targets) target.insert.run('msg-new', 'nocturne new');
    // Keep the original 15-second deadline. An unnecessary first attempt of this length can
    // consume the margin needed for the ordinary three-attempt-duration repeat admission.
    await delay(3900);
    release();
    const [implicit, explicit] = await Promise.all(pending);
    assert.deepEqual(implicit.passages, explicit.passages);
    for (const result of [implicit, explicit]) {
      assert.equal(result.meta.effectiveMode, 'hybrid');
      assert(result.passages.some((p) => p.messageId === 'old' && p.match === 'semantic'));
      assert(result.passages.some((p) => p.messageId === 'new'));
    }
    for (const target of targets)
      assert.deepEqual(
        target.reads.map((s) => s.sourceRefreshedBeforeDispatch),
        [true],
      );
  });
});
