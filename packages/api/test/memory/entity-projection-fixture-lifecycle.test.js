import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Fastify from 'fastify';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { closeEntityProjectionFixture } from '../helpers/entity-projection-fixture.js';

test('cancelled projection fixture settles its probe, HTTP writer and queue before deleting the database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'entity-fixture-close-'));
  const store = new SqliteEvidenceStore(join(root, 'evidence.sqlite'));
  const app = Fastify();
  const probeGate = Promise.withResolvers();
  const requestGate = Promise.withResolvers();
  const queueGate = Promise.withResolvers();
  const requestStarted = Promise.withResolvers();
  const queueStarted = Promise.withResolvers();
  const trace = [];
  let request, queued, probe, closing;
  try {
    await store.initialize();
    const db = store.getDb();
    db.exec('CREATE TABLE teardown_writes (source TEXT)');
    const write = (source) => {
      db.prepare('INSERT INTO teardown_writes VALUES (?)').run(source);
      trace.push(source);
    };
    app.post('/commit', async () => {
      requestStarted.resolve();
      await requestGate.promise;
      await store.runExclusive(() => write('http-writer'));
      return { committed: true };
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    queued = store.runExclusive(async () => {
      queueStarted.resolve();
      await queueGate.promise;
      write('queued-writer');
    });
    probe = probeGate.promise.then(() => write('probe'));
    request = fetch(`http://127.0.0.1:${address.port}/commit`, { method: 'POST' }).then(async (response) => ({
      status: response.status,
      body: await response.json(),
    }));
    for (const pending of [probe, queued, request]) void pending.catch(() => {});
    await Promise.all([queueStarted.promise, requestStarted.promise]);
    const close = store.close.bind(store);
    store.close = () => {
      trace.push('database-close');
      close();
    };
    closing = closeEntityProjectionFixture({
      store,
      root,
      app,
      probe,
      request,
      stopProbe: () => trace.push('probe-stop'),
    });
    void closing.catch(() => {});
    await nextTurn();
    const databaseOpenWhilePending = db.open;
    const rootExistsWhilePending = existsSync(root);
    probeGate.resolve();
    queueGate.resolve();
    requestGate.resolve();
    assert.equal(databaseOpenWhilePending, true, 'cleanup closed SQLite while its owned writers were pending');
    assert.equal(rootExistsWhilePending, true, 'cleanup deleted the database while its owned writers were pending');
    const results = await Promise.allSettled([probe, queued, request, closing]);
    assert.ok(results.every((result) => result.status === 'fulfilled'));
    assert.deepEqual(results[2].value, { status: 200, body: { committed: true } });
    assert.equal(trace[0], 'probe-stop');
    for (const source of ['probe', 'queued-writer', 'http-writer'])
      assert.ok(trace.indexOf(source) < trace.indexOf('database-close'), source);
    assert.equal(db.open, false);
    assert.equal(existsSync(root), false);
  } finally {
    probeGate.resolve();
    queueGate.resolve();
    requestGate.resolve();
    app.server.closeAllConnections();
    await Promise.allSettled([probe, queued, request, closing].filter(Boolean));
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
