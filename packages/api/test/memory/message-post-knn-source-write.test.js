import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import { openVectorGeneration } from '../../dist/domains/memory/open-vector-generation.js';
import { passageVectorKey } from '../../dist/domains/memory/PassageVectorStore.js';
import { reconcileGenerationInvalidations } from '../../dist/domains/memory/vector-generation-invalidation.js';
import { vectorGenerationTables } from '../../dist/domains/memory/vector-generation-tables.js';
import {
  logVectorSearchDegradesTo,
  onVectorReadRepeat,
  onVectorSearchDegrade,
} from '../../dist/domains/memory/vector-search-degrade-report.js';
import { captureVectorSource, commitVectorSource } from '../../dist/domains/memory/vector-source-binding.js';
import { cohortFixture, model } from './g0-ready-tail-fixture.js';

test('a source committed after child KNN and before its local snapshot check gets one fresh vector read', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'passage-after-knn-'));
  const previous = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    TEST_PASSAGE_KNN_BARRIER: process.env.TEST_PASSAGE_KNN_BARRIER,
  };
  process.env.TEST_PASSAGE_KNN_BARRIER = directory;
  const preload = new URL('../helpers/passage-write-after-knn.mjs', import.meta.url);
  process.env.NODE_OPTIONS = [previous.NODE_OPTIONS, `--import=${preload.href}`].filter(Boolean).join(' ');
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const f = await cohortFixture(t);
  const { lifecycle, encoded } = f.boot();
  assert.equal((await lifecycle.activate('on', { rebuildLegacyModel: model.modelId })).ok, true);
  await f.store.upsert([
    { anchor: 'thread-fixture', kind: 'thread', status: 'active', title: 'piano', updatedAt: '2026-11-16' },
  ]);
  const insert = f.store
    .getDb()
    .prepare('INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES(?,?,?,?)');
  insert.run('thread-fixture', 'msg-original', 'piano', '2026-11-16');
  await lifecycle.catchUpAfterReady();
  for (let i = 0; i < 200 && !f.coverage().ready; i++) await delay(10);
  assert.equal(f.coverage().ready, true);
  const options = { visibleThreadIds: ['fixture'], mode: 'hybrid' };
  assert.equal((await f.store.searchMessagePassages('nocturne', options)).meta.effectiveMode, 'hybrid');

  const repeats = [],
    reuseMarks = [],
    errors = [],
    reads = [];
  t.after(
    onVectorReadRepeat((event) => {
      repeats.push(event.outcome);
      reuseMarks.push(event.queryEncodingReused === true);
    }),
  );
  t.after(onVectorSearchDegrade((event) => errors.push(event)));
  const changeAfterKnn = async (change) => {
    repeats.length = reuseMarks.length = errors.length = reads.length = 0;
    for (const name of ['claimed', 'knn-row-count', 'write-completed']) rmSync(join(directory, name), { force: true });
    writeFileSync(join(directory, 'armed'), f.store.getDb().name);
    const pending = f.store.searchMessagePassages('nocturne', {
      ...options,
      deadlineAt: Date.now() + 15000,
      onReadSnapshot: (read) => {
        if (read.outcome === 'fulfilled') reads.push(read);
      },
    });
    const deadline = Date.now() + 6000;
    while (!existsSync(join(directory, 'knn-row-count')) && Date.now() < deadline) await delay(3);
    assert.ok(Number(readFileSync(join(directory, 'knn-row-count'), 'utf8')) > 0);
    try {
      change();
    } finally {
      writeFileSync(join(directory, 'write-completed'), '');
    }
    return pending;
  };
  const failedCompletions = [];
  const log = pino(
    new Writable({
      write(chunk, _encoding, done) {
        const row = JSON.parse(chunk);
        if (row.msg === 'Vector search was read again after a source write') {
          failedCompletions.push(row.outcome);
          throw new Error('fixture repeat log destination failed');
        }
        done();
      },
    }),
  );
  t.after(logVectorSearchDegradesTo(log));
  const countQueryEncodings = () => encoded.filter((s) => s.includes('nocturne')).length;
  const before = countQueryEncodings();
  const result = await changeAfterKnn(() => {
    const db = f.store.getDb();
    insert.run('thread-fixture', 'msg-write', 'concurrent source', '2026-11-16');
    const key = passageVectorKey('thread-fixture', 'msg-write');
    const store = openVectorGeneration(db, model, { passages: true }).passageVectorStore;
    assert.equal(
      commitVectorSource(db, store, captureVectorSource(db, 'passages', key), Float32Array.of(1, 0, 0, 0), model),
      true,
    );
  });
  assert.equal(result.meta.effectiveMode, 'hybrid');
  assert.ok(result.passages.some((p) => p.messageId === 'original' && p.match === 'semantic'));
  assert.deepEqual(repeats, ['recovered']);
  assert.deepEqual(reuseMarks, [true]);
  assert.deepEqual(failedCompletions, ['recovered']);
  assert.deepEqual(
    errors.map((e) => [e.stage, e.errorCategory, e.attempt]),
    [['message_passage_hybrid', 'vector_projection_not_ready', 1]],
  );
  assert.deepEqual(
    reads.map((r) => r.nativeVectorRead?.event),
    ['sql-finish', 'sql-finish'],
  );
  assert(result.passages.some((p) => p.messageId === 'write' && p.match === 'semantic'));
  assert.equal(countQueryEncodings() - before, 1, 'same request repeats KNN with its first successful query encoding');
  const fresh = await f.store.searchMessagePassages('nocturne', options);
  assert.deepEqual(result.passages, fresh.passages);
  assert.equal(countQueryEncodings() - before, 2, 'a new request obtains its own encoding');

  const quarantined = await changeAfterKnn(() => {
    f.quarantineFromAnotherConnection();
    reconcileGenerationInvalidations(f.store.getDb(), vectorGenerationTables('g0'));
  });
  assert.equal(quarantined.meta.effectiveMode, 'lexical');
  assert.deepEqual(repeats, []);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].postKnnSnapshotExpired, true);
  assert.deepEqual(
    reads.map((r) => r.nativeVectorRead?.event ?? null),
    ['sql-finish', null],
  );
});
