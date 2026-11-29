import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { startMessageHanMaintenance } from '../../dist/domains/memory/message-han-maintenance.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';

test('a stalled background batch releases the writer and resumes in a fresh child', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'han-batch-stall-'));
  const entered = join(root, 'entered');
  const hook = join(root, 'slow-first-batch.mjs');
  writeFileSync(
    hook,
    `import {existsSync,writeFileSync} from 'node:fs';
    process.on('message', message => {
      if (message?.job?.kind === 'message-han-batch' && !existsSync(${JSON.stringify(entered)})) {
        writeFileSync(${JSON.stringify(entered)}, '');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      }
    });`,
  );
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [previous, `--import=${pathToFileURL(hook).href}`].filter(Boolean).join(' ');
  const store = new SqliteEvidenceStore(join(root, 'fixture.sqlite'));
  let stop;
  t.after(async () => {
    await stop?.();
    store.close();
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
    rmSync(root, { recursive: true, force: true });
  });
  await store.initialize();
  const warnings = [],
    ready = [];
  stop = startMessageHanMaintenance(store, { info: (row) => ready.push(row), warn: (row) => warnings.push(row) });
  const until = async (check) => {
    const cutoff = Date.now() + 10000;
    while (!check() && Date.now() < cutoff) await delay(10);
    assert.ok(check());
  };
  await until(() => existsSync(entered));
  await store.runExclusive(() => {
    store
      .getDb()
      .prepare(
        "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES('thread-test','msg-test','开工','2026-01-01')",
      )
      .run();
  });
  assert.equal(warnings.length, 1, 'the stalled maintenance job must yield before another write proceeds');
  await until(() => ready.length > 0);
  assert.equal(ready[0].segments, 1);
});
