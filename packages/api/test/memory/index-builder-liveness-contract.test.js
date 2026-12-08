import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { IndexBuilder } from '../../dist/domains/memory/IndexBuilder.js';
import { ProjectionCheckpointBackpressureError } from '../../dist/domains/memory/projection-checkpoints.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { RunLedger } from '../../dist/infrastructure/scheduler/RunLedger.js';
import { createIndexWriterDiagnostics } from '../helpers/index-writer-diagnostics.js';

const linuxSharedTemp = '/dev/shm';

function livenessTempRoot() {
  // Measure SQLite execution and lock contention without the runner's disk writeback.
  // The file-backed checkpoint suite still exercises publication and recovery.
  if (process.platform !== 'linux' || !existsSync(linuxSharedTemp)) return tmpdir();
  const { type, bavail, bsize } = statfsSync(linuxSharedTemp);
  // Reserve space for the corpus, FTS and WAL, including on small container mounts.
  return type === 0x01021994 && bavail * bsize >= 256 * 1024 * 1024 ? linuxSharedTemp : tmpdir();
}

async function fixture(t, tempRoot = tmpdir()) {
  const root = mkdtempSync(join(tempRoot, 'index-contract-'));
  const docs = join(root, 'docs');
  mkdirSync(join(docs, 'features'), { recursive: true });
  const store = new SqliteEvidenceStore(join(root, 'evidence.sqlite'));
  await store.initialize();
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, docs, store };
}
test('startup, force and incremental scans retain complete document passages after a failed discovery', async (t) => {
  const { docs, store } = await fixture(t);
  const path = join(docs, 'features', 'F001-doc.md');
  writeFileSync(path, '---\nfeature_ids: [F001]\n---\n# Fixture\n\nOld body');
  const builder = new IndexBuilder(store, docs);
  assert.equal((await builder.rebuild({ deferThreadIndexing: true })).docsIndexed, 1);
  assert.equal((await builder.rebuild()).docsSkipped, 1);
  const before = store.getDb().prepare('SELECT passage_id,content,created_at FROM evidence_passages').all();
  renameSync(docs, `${docs}-away`);
  await assert.rejects(builder.rebuild({ force: true }), /ENOENT/);
  assert.deepEqual(store.getDb().prepare('SELECT passage_id,content,created_at FROM evidence_passages').all(), before);
  renameSync(`${docs}-away`, docs);
  writeFileSync(path, '---\nfeature_ids: [F001]\n---\n# Fixture\n\nNew body');
  await builder.incrementalUpdate([path]);
  assert.ok((await store.search('New body', { depth: 'raw' })).some((item) => item.anchor === 'F001'));
  assert.equal((await builder.rebuild({ force: true })).docsIndexed, 1);
});
test('overlapping force rebuilds and incremental edits serialize their indexing work', async (t) => {
  const { docs, store } = await fixture(t);
  let active = 0;
  let maximum = 0;
  const builder = new IndexBuilder(store, docs, undefined, undefined, async () => {
    active++;
    maximum = Math.max(maximum, active);
    await pause(20);
    active--;
    return [];
  });
  await Promise.all([
    builder.rebuild({ force: true }),
    builder.rebuild({ force: true }),
    builder.incrementalUpdate([]),
  ]);
  assert.equal(maximum, 1);
});
test(
  'online history indexing yields between message batches while same-DB ledger writes proceed',
  { timeout: 30_000 },
  async (t) => {
    const tempRoot = livenessTempRoot();
    const { root, docs, store } = await fixture(t, tempRoot);
    const messages = Array.from({ length: 2000 }, (_, i) => ({
      id: `m-${i}`,
      threadId: 'fixture',
      content: `message ${i} ${'common text '.repeat(1000)}`,
      timestamp: Date.UTC(2026, 0, 1) + i,
    }));
    const builder = new IndexBuilder(
      store,
      docs,
      undefined,
      undefined,
      () => [{ id: 'fixture', title: 'Fixture', participants: [], lastActiveAt: Date.now() }],
      // Match runtime MessageStore.getByThread: latest N, oldest first.
      (_threadId, limit = 2000) => messages.slice(-limit),
    );
    const diagnostics = createIndexWriterDiagnostics(store.getDb(), { detailed: true });
    const ledger = new RunLedger(diagnostics.database);
    const gaps = [];
    const writes = [];
    const passageCounts = new Set();
    const countPassages = store
      .getDb()
      .prepare("SELECT count(*) AS n FROM evidence_passages WHERE passage_id LIKE 'msg-%'");
    const startedAt = performance.now();
    const phases = [];
    let slowestGap;
    let previous = startedAt;
    const recordGap = (now) => {
      const gapMs = now - previous;
      if (!slowestGap || gapMs > slowestGap.durationMs) {
        slowestGap = { startMs: previous - startedAt, endMs: now - startedAt, durationMs: gapMs };
      }
      previous = now;
      return gapMs;
    };
    const reader = new Database(join(root, 'evidence.sqlite'), { readonly: true });
    const timer = setInterval(() => {
      gaps.push(recordGap(performance.now()));
      const count = countPassages.get().n;
      if (count > 0 && count < messages.length) passageCounts.add(count);
      diagnostics.beforeWrite(count, reader.inTransaction);
      const started = performance.now();
      ledger.record({
        task_id: 'index-fixture',
        subject_key: 'live',
        outcome: 'delivered',
        signal_summary: null,
        duration_ms: 0,
        started_at: Date.now(),
        assigned_cat_id: null,
      });
      const elapsedMs = performance.now() - started;
      writes.push(elapsedMs);
      diagnostics.afterWrite({ startedAt: started, elapsedMs });
    }, 5);
    let pinNextBatch = true;
    let checkpointRetries = 0;
    try {
      // Like runtime catch-up, retry transient maintenance backpressure. The
      // timer's concurrent reads/writes do not guarantee a fully drained WAL.
      // Pin one real snapshot so recovery is exercised on every run, not only
      // when the timer happens to overlap a PASSIVE checkpoint in CI.
      for (;;) {
        try {
          await builder.rebuild({
            force: true,
            onProgress: (phase) => {
              phases.push({ phase, atMs: performance.now() - startedAt });
              diagnostics.phase(phase);
              if (phase === 'thread-passages' && pinNextBatch) {
                pinNextBatch = false;
                reader.exec('BEGIN');
                reader.prepare('SELECT count(*) FROM evidence_passages').get();
              }
            },
          });
          break;
        } catch (error) {
          if (!(error instanceof ProjectionCheckpointBackpressureError) || checkpointRetries >= 3) throw error;
          checkpointRetries++;
          if (reader.inTransaction) reader.exec('ROLLBACK');
          await pause(5);
        }
      }
    } finally {
      reader.close();
      // A final synchronous stretch can finish before the next timer fires.
      recordGap(performance.now());
      clearInterval(timer);
      t.diagnostic(JSON.stringify({ writerDiagnostics: diagnostics.summary() }));
      diagnostics.close();
      // Emit even on rebuild/assertion failure so CI retains phase evidence.
      t.diagnostic(
        JSON.stringify({
          messages: 2000,
          storage: tempRoot === linuxSharedTemp ? 'linux-tmpfs' : 'system-temp',
          turns: gaps.length,
          passageCheckpoints: passageCounts.size,
          checkpointRetries,
          slowestGap,
          maxWriterMs: Math.max(...writes),
          phases,
        }),
      );
    }
    assert.ok(checkpointRetries > 0, 'recover after the temporary reader releases its snapshot');
    assert.equal(countPassages.get().n, 2000);
    const summary = (await store.getByAnchor('thread-fixture')).summary;
    assert.ok(summary.startsWith('[user] message 1900 '), 'summary uses the latest 100 messages');
    assert.ok(passageCounts.size > 1, 'ledger writes observe progress between incomplete passage batches');
    assert.ok(gaps.length > 10);
    assert.ok(slowestGap.durationMs < 250, `max event loop gap ${slowestGap.durationMs}ms`);
    assert.ok(Math.max(...writes) < 100, `writer wait ${Math.max(...writes)}ms`);
  },
);
