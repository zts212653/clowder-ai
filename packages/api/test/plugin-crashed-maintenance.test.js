import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { BundledPluginRuntimeCarrier } from '../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import {
  ExternalPluginLifecycleService,
  PluginLifecycleError,
} from '../dist/domains/plugin/external-plugin-lifecycle.js';
import { HostInventoryControlPlane } from '../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/stores.js';

async function fixture(t) {
  const store = new MemoryPluginInventoryStore();
  let instanceNumber = 0;
  const inventory = new HostInventoryControlPlane(store, {
    createInstanceId: () => `pi_maintenance_${++instanceNumber}`,
    now: () => 1000,
  });
  const events = [];
  const live = new Set();
  let stopFails = false;
  let stopGate;
  let stopEntered;
  let releaseStop;
  const carrier = new BundledPluginRuntimeCarrier({
    inventory: store,
    now: () => 1001,
    runtimes: [
      {
        claims: (record) => record.manifest.pluginId.startsWith('test.crashed-maintenance'),
        async start(id) {
          events.push({ kind: 'start', id });
          live.add(id);
        },
        async stop(id, reason) {
          events.push({ kind: 'stop', id, reason });
          stopEntered?.();
          await stopGate;
          if (stopFails) throw new Error('fixture cleanup failure');
          live.delete(id);
        },
      },
    ],
  });
  const lifecycle = new ExternalPluginLifecycleService({ store, supervisor: carrier, now: () => 1002 });
  const current = async (id) => {
    const value = (await store.snapshot()).instances.find((instance) => instance.pluginInstanceId === id);
    assert.ok(value);
    return value;
  };
  t.after(async () => {
    stopFails = false;
    releaseStop?.();
    stopGate = undefined;
    await carrier.stopAll('test_cleanup');
  });
  return {
    store,
    carrier,
    lifecycle,
    events,
    live,
    current,
    setStopFailure: () => {
      stopFails = true;
    },
    holdStop: () => {
      let release;
      const entered = new Promise((resolve) => {
        stopEntered = resolve;
      });
      stopGate = new Promise((resolve) => {
        release = resolve;
        releaseStop = resolve;
      });
      t.after(release);
      return { entered, release };
    },
    install: async (pluginId = 'test.crashed-maintenance.primary') => {
      const manifest = {
        pluginId,
        version: '0.1.0-alpha.1',
        contractVersion: '0.1.0',
        name: 'Maintenance probe',
        runtime: { transport: 'builtin' },
        features: [{ id: 'test', name: 'Test', resources: [], capabilities: [] }],
      };
      const digest = `sha512-${createHash('sha512').update(pluginId).digest('base64')}`;
      const installed = await inventory.installPackage({
        manifest,
        computedPackageDigest: digest,
        expectedPackageDigest: digest,
        packagePluginId: pluginId,
        signalSchemas: {},
      });
      const prepared = await lifecycle.prepare(installed.pluginInstanceId, 1);
      await lifecycle.enable(installed.pluginInstanceId, prepared.lifecycleRevision);
      return installed.pluginInstanceId;
    },
    crash: async (id) => {
      live.delete(id); // Inner execution ended; its outer carrier can still own the instance.
      await store.transaction(async (tx) => {
        const instance = await tx.instances.get(id);
        assert.ok(instance);
        await tx.instances.put({
          ...instance,
          runtimeState: 'crashed',
          lastRuntimeError: { code: 'UNEXPECTED_RUNTIME_FAILURE', exitCode: null, signal: null, occurredAt: 1003 },
        });
      });
    },
  };
}
test('crashed maintenance releases a retained carrier before mutation and preserves a live sibling', async (t) => {
  const f = await fixture(t);
  const id = await f.install();
  const sibling = await f.install('test.crashed-maintenance.sibling');
  await f.crash(id);
  const before = await f.current(id);
  const siblingBefore = await f.current(sibling);
  f.events.length = 0;
  let rollbacks = 0;
  const result = await f.lifecycle.runWithRuntimeSuspended({
    instanceId: id,
    expectedRevision: before.lifecycleRevision,
    stopReason: 'package_update',
    resumeFailureCode: 'UPDATE_RESUME_FAILED',
    operation: async () => {
      f.events.push({ kind: 'operation', id });
      return 'replacement';
    },
    rollback: async () => {
      rollbacks += 1;
    },
  });
  assert.equal(result.result, 'replacement');
  assert.equal(rollbacks, 0, 'a crashed projection must not force a failed first update');
  assert.deepEqual(f.events, [
    { kind: 'stop', id, reason: 'package_update' },
    { kind: 'operation', id },
    { kind: 'start', id },
  ]);
  assert.equal(result.instance.runtimeState, 'healthy');
  assert.equal(result.instance.activationState, 'enabled');
  assert.equal(result.instance.pluginInstanceId, id);
  assert.equal(result.instance.packageDigest, before.packageDigest);
  assert.deepEqual(await f.current(sibling), siblingBefore);
  assert.ok(f.live.has(sibling));
});
test('crashed maintenance cannot mutate the package when retained cleanup fails', async (t) => {
  const f = await fixture(t);
  const id = await f.install();
  await f.crash(id);
  const before = await f.current(id);
  f.setStopFailure();
  let mutations = 0;
  await assert.rejects(
    f.lifecycle.runWithRuntimeSuspended({
      instanceId: id,
      expectedRevision: before.lifecycleRevision,
      stopReason: 'package_update',
      resumeFailureCode: 'UPDATE_RESUME_FAILED',
      operation: async () => {
        mutations += 1;
      },
    }),
    (error) => error instanceof PluginLifecycleError && error.code === 'STOP_FAILED',
  );
  assert.equal(mutations, 0);
  assert.equal((await f.current(id)).packageDigest, before.packageDigest);
});
test('crashed maintenance also succeeds when its carrier has already been released', async (t) => {
  const f = await fixture(t);
  const id = await f.install();
  await f.carrier.stop(id, 'fixture_already_released');
  await f.crash(id);
  const before = await f.current(id);
  const result = await f.lifecycle.runWithRuntimeSuspended({
    instanceId: id,
    expectedRevision: before.lifecycleRevision,
    stopReason: 'package_update',
    resumeFailureCode: 'UPDATE_RESUME_FAILED',
    operation: async () => 'replacement',
  });
  assert.equal(result.instance.runtimeState, 'healthy');
});
test('crashed maintenance waits for asynchronous cleanup before beginning the package operation', async (t) => {
  const f = await fixture(t);
  const id = await f.install();
  await f.crash(id);
  const before = await f.current(id);
  const gate = f.holdStop();
  let mutations = 0;
  const maintenance = f.lifecycle.runWithRuntimeSuspended({
    instanceId: id,
    expectedRevision: before.lifecycleRevision,
    stopReason: 'package_update',
    resumeFailureCode: 'UPDATE_RESUME_FAILED',
    operation: async () => {
      mutations += 1;
    },
  });
  await Promise.race([gate.entered, maintenance.then(() => assert.fail('cleanup was skipped'))]);
  assert.equal(mutations, 0);
  gate.release();
  await maintenance;
  assert.equal(mutations, 1);
});
test('crashed maintenance cleans retained authority while keeping disabled intent dormant', async (t) => {
  const f = await fixture(t);
  const id = await f.install();
  await f.crash(id);
  await f.store.transaction(async (tx) => {
    const instance = await tx.instances.get(id);
    assert.ok(instance);
    await tx.instances.put({ ...instance, activationState: 'disabled' });
  });
  const before = await f.current(id);
  f.events.length = 0;
  const result = await f.lifecycle.runWithRuntimeSuspended({
    instanceId: id,
    expectedRevision: before.lifecycleRevision,
    stopReason: 'package_update',
    resumeFailureCode: 'UPDATE_RESUME_FAILED',
    operation: async () => {
      f.events.push({ kind: 'operation', id });
    },
  });
  assert.deepEqual(f.events, [
    { kind: 'stop', id, reason: 'package_update' },
    { kind: 'operation', id },
  ]);
  assert.equal(result.instance.activationState, 'disabled');
  assert.equal(result.instance.runtimeState, 'stopped');
  assert.equal(f.live.has(id), false);
});
