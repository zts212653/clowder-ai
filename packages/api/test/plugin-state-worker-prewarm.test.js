import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { HostInventoryControlPlane } from '../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/stores.js';
import { createDormantPluginRuntimeComposition } from '../dist/domains/plugin/runtime-composition.js';
import { PluginStateClient } from '../dist/domains/plugin/state-worker/client.js';
import { candidate, digest } from './helpers/plugin-state-worker-fixture.js';

test('prewarming defers database open and legacy import, then both stores reuse the warmed worker', async (t) => {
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
