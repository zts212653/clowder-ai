import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import { readCapabilitiesConfig } from '../dist/config/capabilities/capability-orchestrator.js';
import { BundledPluginRuntimeCarrier } from '../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { PluginRuntimeCarrierRouter } from '../dist/domains/plugin/carrier/runtime-carrier.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { snapshotInventoryFixture } from './helpers/snapshot-inventory-fixture.js';

/**
 * F202 Train C1 — clause 1 / 2 / 6 of the terminal acceptance contract
 * (docs/architecture/plugin-architecture.md).
 *
 * Clause 2 says every installed instance takes ONE lifecycle path and the carrier is
 * selected from the package manifest, never by the caller. Clause 6 says no Core rule
 * may branch on a specific pluginId. These cases pin both as executable acceptance.
 */

function manifest(overrides = {}) {
  return {
    pluginId: 'dev.clowder.fixture',
    version: '0.1.0',
    contractVersion: '0.1.0',
    name: 'Fixture',
    features: [{ id: 'main', name: 'Main', resources: [], capabilities: [] }],
    runtime: { transport: 'builtin' },
    ...overrides,
  };
}

function inventoryOf(...manifests) {
  const packages = manifests.map((value, index) => ({
    packageDigest: `digest-${index}`,
    pluginId: value.pluginId,
    version: value.version,
    contractVersion: value.contractVersion,
    manifest: value,
    signalSchemas: {},
    packageState: 'installed',
    verifiedAt: 0,
    updatedAt: 0,
  }));
  const instances = packages.map((record, index) => ({
    pluginInstanceId: `instance-${index}`,
    pluginId: record.pluginId,
    packageDigest: record.packageDigest,
    lifecycleState: 'installed',
    configReadiness: 'ready',
    activationState: 'enabled',
    runtimeState: 'stopped',
    lifecycleRevision: 1,
    installedAt: 0,
    updatedAt: 0,
  }));
  const live = new Map(instances.map((instance) => [instance.pluginInstanceId, instance]));
  return snapshotInventoryFixture({
    snapshot: async () => ({ packages, instances: [...live.values()] }),
    transaction: async (apply) =>
      apply({
        instances: {
          get: (id) => live.get(id),
          put: (record) => live.set(record.pluginInstanceId, record),
        },
      }),
  });
}

function recordingCarrier(name, claims, calls) {
  return {
    claims: (admission) => {
      calls.push(`${name}:claims:${admission.packageRecord.pluginId}`);
      return claims(admission);
    },
    start: async (instanceId) => {
      calls.push(`${name}:start:${instanceId}`);
      return { carrier: name };
    },
    stop: async (instanceId, reason) => {
      calls.push(`${name}:stop:${instanceId}:${reason}`);
    },
    stopAll: async (reason) => {
      calls.push(`${name}:stopAll:${reason}`);
    },
  };
}

test('routes every instance through one selection point, resolved from its own manifest', async () => {
  const calls = [];
  const inventory = inventoryOf(
    manifest({ pluginId: 'dev.clowder.bundled' }),
    manifest({ pluginId: 'dev.clowder.external', runtime: { transport: 'stdio', entrypoint: 'dist/main.js' } }),
  );
  const router = new PluginRuntimeCarrierRouter(inventory);
  router.register(
    recordingCarrier('bundled', ({ packageRecord }) => packageRecord.manifest.runtime.transport === 'builtin', calls),
  );
  router.register(
    recordingCarrier('external', ({ packageRecord }) => packageRecord.manifest.runtime.transport !== 'builtin', calls),
  );

  assert.deepEqual(await router.start('instance-0'), { carrier: 'bundled' });
  assert.deepEqual(await router.start('instance-1'), { carrier: 'external' });
  await router.stop('instance-1', 'host_stop');

  assert.deepEqual(calls, [
    'bundled:claims:dev.clowder.bundled',
    'bundled:start:instance-0',
    'bundled:claims:dev.clowder.external',
    'external:claims:dev.clowder.external',
    'external:start:instance-1',
    'bundled:claims:dev.clowder.external',
    'external:claims:dev.clowder.external',
    'external:stop:instance-1:host_stop',
  ]);
});

test('media revocation hook settles before carrier stop and fences a failed stop', async () => {
  const calls = [];
  const inventory = inventoryOf(manifest({ pluginId: 'dev.clowder.bundled' }));
  let failRevoke = false;
  const router = new PluginRuntimeCarrierRouter(inventory, undefined, undefined, async (instanceId) => {
    calls.push(`revoke:${instanceId}`);
    if (failRevoke) throw new Error('audit unavailable');
  });
  router.register(recordingCarrier('bundled', () => true, calls));
  await router.stop('instance-0', 'host_stop');
  assert.ok(calls.indexOf('revoke:instance-0') < calls.indexOf('bundled:stop:instance-0:host_stop'));
  calls.length = 0;
  failRevoke = true;
  await assert.rejects(router.stop('instance-0', 'host_stop'), /audit unavailable/);
  assert.equal(
    calls.some((call) => call.includes(':stop:')),
    false,
    'stop cannot finish before revoke is durable',
  );
});

test('memory recall compatibility starts only after the old carrier actually closes', async () => {
  const memoryProvider = new MemoryPluginHost();
  const instanceId = 'instance-0';
  const inventory = inventoryOf(manifest({ pluginId: 'official.memory' }));
  await memoryProvider.admit(
    {
      instance: { pluginInstanceId: instanceId },
      packageRecord: {
        pluginId: 'official.memory',
        provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
      },
    },
    {
      exposes: async () => true,
      attempt: async () => ({
        status: 'returned',
        value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, 'index.threads.recall'] },
      }),
    },
  );
  memoryProvider.markReady(instanceId);
  const router = new PluginRuntimeCarrierRouter(inventory, undefined, { memoryProvider }, async (id) => {
    memoryProvider.deactivate(id);
  });
  const entered = Promise.withResolvers();
  const close = Promise.withResolvers();
  let fail = true;
  router.register({
    ...recordingCarrier('memory-fixture', () => true, []),
    async stop() {
      if (!fail) return;
      entered.resolve();
      await close.promise;
      throw new Error('write queue did not close');
    },
  });
  const stopping = router.stop(instanceId);
  const refused = assert.rejects(stopping, /write queue did not close/);
  await entered.promise;
  const eligibleWhileClosing = memoryProvider.usesLegacyRecallProtection();
  close.resolve();
  await refused;
  assert.equal(eligibleWhileClosing, false);
  assert.equal(memoryProvider.usesLegacyRecallProtection(), false);
  fail = false;
  await router.stop(instanceId);
  assert.equal(memoryProvider.usesLegacyRecallProtection(), true);
});

test('declared skills activate independently of the selected runtime carrier', async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'f202-c1-carrier-skill-project-'));
  const packageRoot = await mkdtemp(join(tmpdir(), 'f202-c1-carrier-skill-package-'));
  t.after(() => Promise.all([projectRoot, packageRoot].map((root) => rm(root, { recursive: true, force: true }))));
  await mkdir(join(packageRoot, 'skills/portable-skill'), { recursive: true });
  await writeFile(join(packageRoot, 'skills/portable-skill/SKILL.md'), '# Portable Skill\n', 'utf8');
  const portableManifest = manifest({
    pluginId: 'dev.clowder.external-skill',
    runtime: { transport: 'stdio', entrypoint: 'dist/main.js' },
    contributions: [{ type: 'skill', id: 'portable-skill', path: 'skills/portable-skill' }],
    features: [
      {
        id: 'main',
        name: 'Main',
        resources: [],
        contributions: [{ type: 'skill', id: 'portable-skill' }],
        capabilities: [],
      },
    ],
  });
  const inventory = inventoryOf(portableManifest);
  const packages = {
    resolveInstalledPackage: async () => ({
      rootDir: packageRoot,
      manifest: portableManifest,
      verifyIntegrity: async () => {},
      release: async () => {},
    }),
  };
  const router = new PluginRuntimeCarrierRouter(inventory, { projectRoot, packages });
  router.register(recordingCarrier('external', () => true, []));

  await router.start('instance-0');
  const active = await readCapabilitiesConfig(projectRoot);
  assert.ok(
    active?.capabilities.some(
      (capability) => capability.type === 'skill' && capability.pluginId === portableManifest.pluginId,
    ),
  );

  await router.stop('instance-0', 'owner_disabled');
  const stopped = await readCapabilitiesConfig(projectRoot);
  assert.equal(
    stopped?.capabilities.some(
      (capability) => capability.type === 'skill' && capability.pluginId === portableManifest.pluginId,
    ),
    false,
  );
});

test('refuses an unclaimed package with one typed runtime error, not a bare host Error', async () => {
  const router = new PluginRuntimeCarrierRouter(inventoryOf(manifest()));
  router.register(
    recordingCarrier('external', ({ packageRecord }) => packageRecord.manifest.runtime.transport !== 'builtin', []),
  );

  await assert.rejects(router.start('instance-0'), (error) => {
    assert.equal(error.name, 'ExternalPluginRuntimeError');
    assert.equal(error.code, 'UNSUPPORTED_TRANSPORT');
    return true;
  });
  await assert.rejects(router.start('instance-missing'), (error) => {
    assert.equal(error.code, 'INSTANCE_NOT_RUNNABLE');
    return true;
  });
});

test('shutdown reaches every registered carrier and surfaces the failure', async () => {
  const calls = [];
  const router = new PluginRuntimeCarrierRouter(inventoryOf(manifest()));
  router.register({
    claims: () => true,
    start: async () => undefined,
    stop: async () => undefined,
    stopAll: async () => {
      calls.push('first');
      throw new Error('first carrier refused to stop');
    },
  });
  router.register(recordingCarrier('second', () => true, calls));

  await assert.rejects(router.stopAll('host_shutdown'), /first carrier refused to stop/);
  assert.deepEqual(calls, ['first', 'second:stopAll:host_shutdown']);
});

test('restart recovery sums carrier recovery and propagates a carrier refusal', async () => {
  const router = new PluginRuntimeCarrierRouter(inventoryOf(manifest()));
  router.register({ ...recordingCarrier('bundled', () => true, []), recoverAfterRestart: async () => 0 });
  router.register({ ...recordingCarrier('external', () => false, []), recoverAfterRestart: async () => 3 });
  assert.equal(await router.recoverAfterRestart(), 3);

  const refusing = new PluginRuntimeCarrierRouter(inventoryOf(manifest()));
  refusing.register({
    ...recordingCarrier('bundled', () => true, []),
    recoverAfterRestart: async () => {
      throw new Error('bundled authority still active');
    },
  });
  await assert.rejects(refusing.recoverAfterRestart(), /bundled authority still active/);
});

test('a bundled runtime claims the package it declares — the router never names one', async () => {
  const started = [];
  const fixtureRuntime = {
    claims: (packageRecord) => packageRecord.manifest.pluginId === 'dev.clowder.bundled-fixture',
    start: async (instanceId) => {
      started.push(instanceId);
    },
    stop: async () => undefined,
  };
  const inventory = inventoryOf(
    manifest({ pluginId: 'dev.clowder.bundled-fixture' }),
    manifest({ pluginId: 'dev.clowder.unimplemented' }),
    manifest({ pluginId: 'dev.clowder.external', runtime: { transport: 'stdio', entrypoint: 'dist/main.js' } }),
  );
  const carrier = new BundledPluginRuntimeCarrier({ inventory, runtimes: [fixtureRuntime] });
  const snapshot = await inventory.snapshot();
  const admissionOf = (index) => ({ instance: snapshot.instances[index], packageRecord: snapshot.packages[index] });

  assert.equal(carrier.claims(admissionOf(0)), true);
  assert.equal(carrier.claims(admissionOf(1)), false, 'an unimplemented builtin package is not this carrier’s');
  assert.equal(carrier.claims(admissionOf(2)), false, 'a stdio package is never carried in Host process');

  await carrier.start('instance-0');
  assert.deepEqual(started, ['instance-0']);
});

test('runtime readiness is announced only after a successful uncanceled carrier start', async () => {
  for (const outcome of ['ready', 'failed', 'stopped']) {
    const reached = Promise.withResolvers();
    const released = Promise.withResolvers();
    const ready = [];
    const router = new PluginRuntimeCarrierRouter(
      inventoryOf(manifest()),
      undefined,
      undefined,
      undefined,
      undefined,
      (instanceId) => ready.push(instanceId),
    );
    router.register({
      ...recordingCarrier('fixture', () => true, []),
      async start() {
        reached.resolve();
        await released.promise;
        if (outcome === 'failed') throw new Error('start_failed');
      },
    });
    const starting = router.start('instance-0');
    await reached.promise;
    assert.deepEqual(ready, [], 'registration during start is not runtime-ready');
    if (outcome === 'stopped') await router.stop('instance-0');
    released.resolve();
    if (outcome === 'failed') await assert.rejects(starting, /start_failed/);
    else if (outcome === 'stopped') await assert.rejects(starting, /activation changed/i);
    else await starting;
    assert.deepEqual(ready, outcome === 'ready' ? ['instance-0'] : []);
  }
});
