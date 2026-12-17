import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateManifest } from '@clowder-ai/plugin-contract';

import {
  BundledPluginRuntimeCarrier,
  HostInventoryControlPlane,
  MemoryPluginInventoryStore,
} from '../dist/domains/plugin/index.js';

const builtinManifest = validateManifest({
  pluginId: 'fixture.builtin-runtime',
  version: '1.0.0',
  contractVersion: '0.3.3-candidate.1',
  name: 'Builtin runtime fixture',
  features: [{ id: 'fixture', name: 'Fixture', resources: [], capabilities: [] }],
  runtime: { transport: 'builtin', entrypoint: 'dist/plugin-entrypoint.js' },
});
if (!builtinManifest.valid) throw new Error('invalid builtin fixture manifest');
const BUILTIN_MANIFEST = builtinManifest.manifest;
const BUILTIN_DIGEST = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;

test('bundled carrier starts and stops the bundled Connector without external process authority', async () => {
  const store = new MemoryPluginInventoryStore();
  const inventory = new HostInventoryControlPlane(store, {
    createInstanceId: () => 'pi_collective_connector',
    now: () => 30_000,
  });
  const installed = await inventory.installPackage({
    manifest: BUILTIN_MANIFEST,
    computedPackageDigest: BUILTIN_DIGEST,
    expectedPackageDigest: BUILTIN_DIGEST,
    packagePluginId: BUILTIN_MANIFEST.pluginId,
    signalSchemas: {},
  });
  await store.transaction((transaction) => {
    const instance = transaction.instances.get(installed.pluginInstanceId);
    transaction.instances.put({
      ...instance,
      configReadiness: 'ready',
      activationState: 'enabled',
    });
  });

  const calls = [];
  const runtime = {
    claims: (packageRecord) => packageRecord.manifest.pluginId === BUILTIN_MANIFEST.pluginId,
    async start(pluginInstanceId) {
      calls.push(['builtin-start', pluginInstanceId]);
    },
    async stop(pluginInstanceId, reason) {
      calls.push(['builtin-stop', pluginInstanceId, reason]);
    },
  };
  const supervisor = new BundledPluginRuntimeCarrier({
    inventory: store,
    runtimes: [runtime],
    now: () => 30_001,
  });

  const snapshot = await store.snapshot();
  assert.equal(
    supervisor.claims({ instance: snapshot.instances[0], packageRecord: snapshot.packages[0] }),
    true,
    'the bundled package belongs to the runtime that declares it',
  );
  assert.equal(
    supervisor.claims({
      instance: snapshot.instances[0],
      packageRecord: {
        ...snapshot.packages[0],
        manifest: { ...BUILTIN_MANIFEST, pluginId: 'official.other-package' },
      },
    }),
    false,
    'a package no bundled runtime implements is declined, not delegated',
  );

  let releaseHost;
  let hostEntered;
  const hostReady = new Promise((resolve) => {
    hostEntered = resolve;
  });
  const hostAdmission = new Promise((resolve) => {
    releaseHost = resolve;
  });
  const starting = supervisor.start(installed.pluginInstanceId, async () => {
    hostEntered();
    await hostAdmission;
  });
  try {
    await Promise.race([
      hostReady,
      starting.then(() => assert.fail('runtime must not become healthy before Host contributions are admitted')),
    ]);
    assert.equal((await store.snapshot()).instances[0].runtimeState, 'starting');
  } finally {
    releaseHost();
  }
  await starting;
  let instance = (await store.snapshot()).instances[0];
  assert.equal(instance.runtimeState, 'healthy');
  assert.equal(instance.lifecycleRevision, 1, 'runtime health must not advance owner lifecycle fences');

  await supervisor.stop(installed.pluginInstanceId, 'owner_disabled');
  instance = (await store.snapshot()).instances[0];
  assert.equal(instance.runtimeState, 'stopped');
  assert.equal(instance.lifecycleRevision, 1);
  assert.deepEqual(calls, [
    ['builtin-start', installed.pluginInstanceId],
    ['builtin-stop', installed.pluginInstanceId, 'owner_disabled'],
  ]);
});
