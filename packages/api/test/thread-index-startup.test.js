import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { isNewEvidenceDatabase, registerThreadIndexCatchUp } from '../dist/domains/memory/thread-index-startup.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('listens and answers readiness while the history source is still blocked', async () => {
  const app = Fastify();
  const entered = deferred(),
    release = deferred(),
    finished = deferred();
  app.get('/ready', async () => ({ status: 'ready' }));
  registerThreadIndexCatchUp(app, {
    async refreshThreadIndex() {
      assert.equal(app.server.listening, true);
      entered.resolve();
      await release.promise;
      return { docsIndexed: 1, docsSkipped: 0, durationMs: 1 };
    },
    startPassageEmbeddingWarmup() {
      finished.resolve();
    },
  });
  try {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    await entered.promise;
    const response = await fetch(`${address}/ready`, { signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ready' });
  } finally {
    release.resolve();
    await finished.promise;
    await app.close();
  }
});

test('closing the server aborts and drains a running history catch-up', async () => {
  const app = Fastify();
  const entered = deferred();
  let cancelled = false;
  registerThreadIndexCatchUp(app, {
    async refreshThreadIndex({ signal }) {
      entered.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      cancelled = true;
      signal.throwIfAborted();
    },
    startPassageEmbeddingWarmup() {
      assert.fail('cancelled catch-up must not start embedding');
    },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  await entered.promise;
  await app.close();
  assert.equal(cancelled, true);
});

test('failed catch-up leaves the HTTP service available and close cancels its retry', async () => {
  const app = Fastify();
  let attempts = 0;
  const entered = deferred();
  app.get('/ready', async () => ({ status: 'ready' }));
  registerThreadIndexCatchUp(app, {
    async refreshThreadIndex() {
      attempts++;
      entered.resolve();
      throw new Error('source unavailable');
    },
    startPassageEmbeddingWarmup() {
      assert.fail('failed catch-up must not start embedding');
    },
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    await entered.promise;
    assert.equal((await fetch(`${address}/ready`)).status, 200);
  } finally {
    await app.close();
  }
  await delay(5);
  assert.equal(attempts, 1);
});

test('a pre-existing database or recovery sidecar prevents the fresh startup path', () => {
  const root = mkdtempSync(join(tmpdir(), 'new-evidence-database-'));
  const path = join(root, 'evidence.sqlite');
  try {
    assert.equal(isNewEvidenceDatabase(path), true);
    assert.equal(isNewEvidenceDatabase(':memory:'), false);
    writeFileSync(path + '-wal', '');
    assert.equal(isNewEvidenceDatabase(path), false);
    rmSync(path + '-wal');
    writeFileSync(path, '');
    assert.equal(isNewEvidenceDatabase(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a blocked fresh document rebuild does not block HTTP and is drained before closing SQLite', async () => {
  const app = Fastify();
  const entered = deferred();
  const stages = [];
  app.get('/health', () => ({ ok: true }));
  app.get('/api/non-memory', () => ({ value: 'visible' }));
  app.addHook('onClose', async () => {
    stages.push('sqlite-close');
  });
  registerThreadIndexCatchUp(
    app,
    {
      async refreshThreadIndex() {
        assert.fail('aborted documents must not start history catch-up');
      },
      startPassageEmbeddingWarmup() {
        assert.fail('aborted documents must not start vector catch-up');
      },
    },
    undefined,
    async (signal) => {
      assert.equal(app.server.listening, true);
      entered.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      stages.push('documents-drained');
      signal.throwIfAborted();
    },
  );
  try {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    await entered.promise;
    assert.equal((await fetch(address + '/health')).status, 200);
    assert.deepEqual(await (await fetch(address + '/api/non-memory')).json(), { value: 'visible' });
  } finally {
    await app.close();
  }
  assert.deepEqual(stages, ['documents-drained', 'sqlite-close']);
});

test('production keeps the existing database pass before the background listener', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(source, /isNewEvidenceDatabase\(evidenceDbPath\)[\s\S]*?openHostSchedulerDatabase\(evidenceDbPath\)/);
  assert.match(source, /if \(!firstDocumentIndexPending\) \{\s*try \{\s*await rebuildDocuments\(\)/);
  assert.match(source, /builder\.rebuild\(\{\s*deferThreadIndexing: true,\s*deferDocumentEmbedding: true,/);
  assert.match(source, /registerThreadIndexCatchUp\(\s*app,\s*builder,/);
});

test('vector catch-up warnings retain native timeout diagnostics instead of an empty error object', async () => {
  const observed = deferred();
  let record;
  const app = Fastify({
    logger: {
      stream: {
        write(line) {
          const row = JSON.parse(line);
          if (row.msg === '[api] F102: thread vector catch-up failed (non-fatal)') {
            record = row;
            observed.resolve();
          }
        },
      },
    },
  });
  registerThreadIndexCatchUp(
    app,
    {
      refreshThreadIndex: async () => ({ docsIndexed: 0, docsSkipped: 0, durationMs: 1 }),
    },
    async () => {
      throw new DOMException('The operation timed out', 'TimeoutError');
    },
  );
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    await observed.promise;
    assert.equal(record.err?.message, 'The operation timed out');
    assert.equal(record.err?.code, 23);
  } finally {
    await app.close();
  }
});
