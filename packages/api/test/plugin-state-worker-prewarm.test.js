import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import workerThreads from 'node:worker_threads';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { HostInventoryControlPlane } from '../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/stores.js';
import { createDormantPluginRuntimeComposition } from '../dist/domains/plugin/runtime-composition.js';
import { PluginStateClient } from '../dist/domains/plugin/state-worker/client.js';
import { candidate, digest } from './helpers/plugin-state-worker-fixture.js';

async function startupFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'plugin-state-prewarm-'));
  const paths = {
    inventorySnapshotPath: join(root, 'inventory.json'),
    brokerSnapshotPath: join(root, 'broker.json'),
    packagesRoot: join(root, 'packages'),
  };
  const client = new PluginStateClient();
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot: root,
    paths,
    messageStore: new MessageStore(),
    stateClient: client,
  });
  t.after(async () => {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  return { root, paths, client, runtime };
}

test('prewarming defers database open and legacy import, then both stores reuse the warmed worker', async (t) => {
  const { root, paths, client, runtime } = await startupFixture(t);
  await writeFile(paths.inventorySnapshotPath, '{unfinished');
  await client.warm();
  const warmedWorker = client.worker;
  assert.ok(client.running);
  assert.deepEqual(await readdir(root), ['inventory.json']);
  for (const domain of ['inventory', 'broker']) {
    await assert.rejects(client.request({ op: 'hasRecords', domain }), /database is not open/i);
  }

  const legacy = new MemoryPluginInventoryStore();
  await new HostInventoryControlPlane(legacy).installPackage(candidate);
  await writeFile(paths.inventorySnapshotPath, JSON.stringify(await legacy.snapshot()));
  await runtime.recoverAfterRestart();

  assert.equal(await client.request({ op: 'hasRecords', domain: 'inventory' }), true);
  assert.equal(await client.request({ op: 'hasRecords', domain: 'broker' }), false);
  assert.equal((await runtime.inventoryStore.read.packages.get(digest)).packageDigest, digest);
  assert.equal(client.worker, warmedWorker);
});

const NativeWorker = workerThreads.Worker;
for (const failure of ['synchronous constructor failure', 'asynchronous exit']) {
  test(`optional prewarming tolerates ${failure} and recovery starts a new worker`, async (t) => {
    const { paths, client, runtime } = await startupFixture(t);
    const legacy = new MemoryPluginInventoryStore();
    await new HostInventoryControlPlane(legacy).installPackage(candidate);
    await writeFile(paths.inventorySnapshotPath, JSON.stringify(await legacy.snapshot()));

    const synchronous = failure === 'synchronous constructor failure';
    const message = synchronous ? 'injected worker constructor failure' : 'injected worker exit';
    let starts = 0;
    function startWorker(entry, options) {
      if (++starts !== 1) return new NativeWorker(entry, options);
      if (synchronous) throw new Error(message);
      return new NativeWorker('throw new Error("injected worker exit")', { eval: true });
    }
    const workerMock = t.mock.method(workerThreads, 'Worker', startWorker);
    syncBuiltinESMExports();
    t.after(() => {
      workerMock.mock.restore();
      syncBuiltinESMExports();
    });

    // Match the API's optional prewarm call, which must return before the lazy recovery.
    let prewarmFailure;
    await client.warm().catch((error) => {
      prewarmFailure = error;
    });
    assert.equal(prewarmFailure?.message, message);
    assert.equal(starts, 1);
    assert.equal(client.running, false);

    await runtime.recoverAfterRestart();
    assert.equal(starts, 2);
    assert.equal((await runtime.inventoryStore.read.packages.get(digest)).packageDigest, digest);
    assert.equal(await client.request({ op: 'hasRecords', domain: 'broker' }), false);
  });
}
