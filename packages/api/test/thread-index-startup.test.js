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

test('the Host runs its startup scanner only while it owns the project index', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const factory = readFileSync(new URL('../src/domains/memory/factory.ts', import.meta.url), 'utf8');
  assert.match(source, /onProjectIndexReady\(\(\) =>/);
  assert.match(source, /projectIndex\(\{ kind: 'start' \}\)/);
  assert.match(source, /if \(!indexBuilder\.canRebuildOnHost\(\)\) return;\s*try \{\s*await rebuildDocuments\(/);
  assert.match(source, /indexBuilder\.canRebuildOnHost\(\) \? indexBuilder\.refreshHostPublication\(\)/);
  assert.doesNotMatch(factory, /new IndexBuilder\(/);
  assert.match(source, /registerThreadIndexCatchUp\(\s*app,\s*indexBuilder,/);
  assert.ok(
    source.indexOf('isNewEvidenceDatabase(evidenceDbPath)') <
      source.indexOf('openHostSchedulerDatabase(evidenceDbPath)'),
  );
  assert.match(source, /await rebuildDocuments\(signal\)/);
});

test('startup scanner ownership transfers with real provider start/stop behavior', async () => {
  // Real behavior verification (not source-text regex): drive a MemoryPluginHost through the
  // production start/stop sequence and assert the scanner gate outcome matches the ownership state
  // at each step — fresh host scans, plugin-active suppresses the host scan, stop restores it.
  const { MemoryPluginHost, MEMORY_HOST_REQUIRED_OPERATIONS } = await import(
    '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js'
  );
  const { memoryDescriptor } = await import('@clowder-ai/plugin-memory-contract');
  const { SqliteEvidenceStore } = await import('../dist/domains/memory/SqliteEvidenceStore.js');
  const { HostedProjectIndex } = await import('../dist/domains/memory/HostedProjectIndex.js');

  const descriptor = () => ({ ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS] });
  const pluginInstanceId = 'startup-scanner-instance';
  const admission = {
    instance: { pluginInstanceId },
    packageRecord: {
      pluginId: 'official.memory',
      provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
    },
  };

  const provider = new MemoryPluginHost();
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  try {
    let pluginRebuilds = 0;
    const index = new HostedProjectIndex(store, {
      project: async () => {
        pluginRebuilds++;
        return { docsIndexed: 1, docsSkipped: 0, durationMs: 0 };
      },
      sourceRoot: '.',
      threadListFn: async () => [],
      legacy: { owner: provider, excludes: [] },
    });

    // onListen gate from index.ts L1890: `if (!indexBuilder.canRebuildOnHost()) return;`
    // then `indexBuilder.rebuild(...)`. Model exactly that.
    const hostStartupScan = () => {
      if (!index.canRebuildOnHost()) return { scanned: false };
      return { scanned: true };
    };

    // 1. Fresh host — no plugin: Host owns the index and scans at startup.
    assert.deepEqual(hostStartupScan(), { scanned: true }, 'fresh host scans at startup');

    // 2. Plugin starts and becomes ready: ownership transfers, host startup scan is suppressed.
    await provider.beginMemoryStart(admission);
    await provider.admit(admission, {
      exposes: async () => true,
      async attempt() {
        return { status: 'returned', value: descriptor() };
      },
    });
    provider.markReady(pluginInstanceId);
    provider.finishMemoryStart(pluginInstanceId);
    assert.deepEqual(hostStartupScan(), { scanned: false }, 'active plugin suppresses host startup scan');

    // 3. Plugin stops (drained): ownership returns, host startup scan resumes.
    provider.beginStop(pluginInstanceId);
    await provider.finishStop(pluginInstanceId);
    assert.deepEqual(hostStartupScan(), { scanned: true }, 'host startup scan resumes after plugin stop');

    // The plugin-side start path (index.ts L1868 onProjectIndexReady → projectIndex start) is the
    // plugin's own scan trigger; count a plugin rebuild through the hosted index while active.
    // Re-activate to assert the plugin scan path itself fires.
    await provider.beginMemoryStart(admission);
    await provider.admit(admission, {
      exposes: async () => true,
      async attempt() {
        return { status: 'returned', value: descriptor() };
      },
    });
    provider.markReady(pluginInstanceId);
    provider.finishMemoryStart(pluginInstanceId);
    const result = await index.rebuild({ deferThreadIndexing: true, deferDocumentEmbedding: true });
    assert.equal(pluginRebuilds, 1, 'plugin scan fires while plugin owns the index');
    assert.equal(result.docsIndexed, 1);
  } finally {
    store.close();
  }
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

test('disable-takeover same-process: Host reads A and B after plugin stop, restart does not double-index', async (t) => {
  // A/B/C acceptance without Redis: one shared evidence file. Host writes thread-A through the
  // legacy IndexBuilder (embedded writer), the plugin writes thread-B through the same store
  // surface (production plugin writes via the identical SqliteEvidenceStore contract), the plugin
  // is then disabled. Invariants: after takeover the Host reads both A and B; Host writes C; on
  // restart the scanner does not double-index A/B/C — they are skipped because sourceHash matches.
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { IndexBuilder } = await import('../dist/domains/memory/IndexBuilder.js');
  const { SqliteEvidenceStore } = await import('../dist/domains/memory/SqliteEvidenceStore.js');

  const dir = await mkdtemp(join(tmpdir(), 'disable-takeover-abc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const scanRoot = dir;
  const threadSnapshot = (id, title) => ({
    id,
    title,
    participants: [],
    threadMemory: { summary: `summary of ${id}` },
    lastActiveAt: 1000,
  });

  // Phase A: Host writes thread-A through the embedded writer.
  const storeA = new SqliteEvidenceStore(dbPath);
  await storeA.initialize();
  try {
    const hostBuilder = new IndexBuilder(storeA, scanRoot, undefined, undefined, async () => [
      threadSnapshot('thread-aaa', 'Alpha'),
    ]);
    const resultA = await hostBuilder.refreshThreadIndex();
    assert.equal(resultA.docsIndexed, 1, 'Host indexes thread-A');
    assert.ok(await storeA.getByAnchor('thread-thread-aaa'), 'thread-A row exists');
  } finally {
    storeA.close();
  }

  // Phase B: plugin writes thread-B to the same file through a store opened independently —
  // this is the production topology: two writers never open the file at the same time.
  const storeB = new SqliteEvidenceStore(dbPath);
  await storeB.initialize();
  try {
    const pluginBuilder = new IndexBuilder(storeB, scanRoot, undefined, undefined, async () => [
      threadSnapshot('thread-aaa', 'Alpha'),
      threadSnapshot('thread-bbb', 'Beta'),
    ]);
    const resultB = await pluginBuilder.refreshThreadIndex();
    assert.equal(resultB.docsIndexed, 1, 'plugin indexes only the new thread-B');
    assert.equal(resultB.docsSkipped, 1, 'plugin skips thread-A — already indexed, not double-written');
    assert.ok(await storeB.getByAnchor('thread-thread-bbb'), 'thread-B row exists');
  } finally {
    storeB.close();
  }

  // Phase C: plugin disabled — Host reopens and must read both A and B, then writes C.
  const storeC = new SqliteEvidenceStore(dbPath);
  await storeC.initialize();
  try {
    const rowA = await storeC.getByAnchor('thread-thread-aaa');
    const rowB = await storeC.getByAnchor('thread-thread-bbb');
    assert.ok(rowA, 'Host reads thread-A after plugin stop');
    assert.ok(rowB, 'Host reads thread-B after plugin stop');

    const hostBuilder = new IndexBuilder(storeC, scanRoot, undefined, undefined, async () => [
      threadSnapshot('thread-aaa', 'Alpha'),
      threadSnapshot('thread-bbb', 'Beta'),
      threadSnapshot('thread-ccc', 'Gamma'),
    ]);
    const resultC = await hostBuilder.refreshThreadIndex();
    assert.equal(resultC.docsIndexed, 1, 'Host indexes only the new thread-C');
    assert.equal(resultC.docsSkipped, 2, 'A and B are skipped — no double-write after takeover');
    assert.ok(await storeC.getByAnchor('thread-thread-ccc'), 'thread-C row exists');
  } finally {
    storeC.close();
  }

  // Restart: a fresh open plus a full scan must skip all three — nothing re-indexes.
  const storeRestart = new SqliteEvidenceStore(dbPath);
  await storeRestart.initialize();
  try {
    const hostBuilder = new IndexBuilder(storeRestart, scanRoot, undefined, undefined, async () => [
      threadSnapshot('thread-aaa', 'Alpha'),
      threadSnapshot('thread-bbb', 'Beta'),
      threadSnapshot('thread-ccc', 'Gamma'),
    ]);
    const resultRestart = await hostBuilder.refreshThreadIndex();
    assert.equal(resultRestart.docsIndexed, 0, 'restart does not re-index');
    assert.equal(resultRestart.docsSkipped, 3, 'all three rows are skipped after restart');
  } finally {
    storeRestart.close();
  }
});

test('a retained plugin can rebuild documents before it supports the thread writer', async () => {
  const { HostedProjectIndex } = await import('../dist/domains/memory/HostedProjectIndex.js');
  const { SqliteEvidenceStore } = await import('../dist/domains/memory/SqliteEvidenceStore.js');
  const { MemoryProviderCallError } = await import('../dist/domains/plugin/host-surface/memory/memory-plugin-host.js');
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  try {
    const index = new HostedProjectIndex(store, {
      project: async () => ({ docsIndexed: 1, docsSkipped: 0, durationMs: 0 }),
      sourceRoot: '.',
      threadListFn: async () => [
        { id: 'retained-thread', title: 'Retained history', lastActiveAt: 0, participants: [] },
      ],
      threadWriter: async () => {
        throw new MemoryProviderCallError('not_started');
      },
    });
    const before = store.getDb().prepare('SELECT total_changes()').pluck().get();
    const result = await index.rebuild();
    assert.equal(result.docsIndexed, 1);
    assert.equal(store.getDb().prepare('SELECT total_changes()').pluck().get(), before);
  } finally {
    store.close();
  }
});
