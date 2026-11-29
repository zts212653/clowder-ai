import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { BundledPluginRuntimeCarrier } from '../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { PluginRuntimeCarrierRouter } from '../dist/domains/plugin/carrier/runtime-carrier.js';
import { ExternalPluginLifecycleService } from '../dist/domains/plugin/external-plugin-lifecycle.js';
import { HostInventoryControlPlane } from '../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/stores.js';
import { LocalPluginPackageAdmission } from '../dist/domains/plugin/manager/local-package-admission.js';

const pluginId = 'test.crashed-maintenance.retry';

async function archive(root, version) {
  const stage = join(root, version);
  const packageRoot = join(stage, 'package');
  await mkdir(join(packageRoot, 'dist'), { recursive: true });
  await writeFile(
    join(packageRoot, 'manifest.json'),
    JSON.stringify({
      pluginId,
      version,
      contractVersion: '0.1.0',
      name: 'Maintenance retry',
      features: [{ id: 'test', name: 'Test', resources: [], capabilities: [] }],
      runtime: { transport: 'builtin', entrypoint: 'dist/entrypoint.js' },
    }),
  );
  await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: '@test/maintenance-retry', version }));
  await writeFile(join(packageRoot, 'dist/entrypoint.js'), 'export default {}\n');
  await promisify(execFile)('tar', ['-czf', 'plugin.tgz', 'package'], { cwd: stage });
  return { kind: 'local-archive', path: join(stage, 'plugin.tgz') };
}

for (const activationState of ['enabled', 'disabled']) {
  test(`a retried crashed archive replacement preserves ${activationState} intent after cleanup fails once`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cat-cafe-crashed-maintenance-retry-'));
    const store = new MemoryPluginInventoryStore();
    const inventory = new HostInventoryControlPlane(store, { createInstanceId: () => 'pi_retry' });
    const supervisor = new PluginRuntimeCarrierRouter(store);
    const events = [];
    let stopFails = false;
    supervisor.register(
      new BundledPluginRuntimeCarrier({
        inventory: store,
        runtimes: [
          {
            claims: (pkg) => pkg.manifest.pluginId === pluginId,
            start: async (_id, pkg) => {
              events.push(['start', pkg.packageDigest]);
            },
            stop: async (id) => {
              events.push(['stop', (await store.readAuthority(id)).instance.packageDigest]);
              if (stopFails) {
                stopFails = false;
                throw new Error('one-time cleanup failure');
              }
            },
          },
        ],
      }),
    );
    t.after(async () => {
      stopFails = false;
      try {
        await supervisor.stopAll('test_cleanup');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const lifecycle = new ExternalPluginLifecycleService({ store, supervisor });
    const admission = new LocalPluginPackageAdmission({ inventory, packagesRoot: join(root, 'installed'), lifecycle });
    const original = await admission.install(await archive(root, '0.1.0-alpha.1'));
    const id = original.pluginInstanceId;
    const prepared = await lifecycle.prepare(id, 1);
    await lifecycle.enable(id, prepared.lifecycleRevision);
    await store.transaction(async (tx) => {
      const current = await tx.instances.get(id);
      await tx.instances.put({ ...current, activationState, runtimeState: 'crashed' });
    });
    const before = (await store.readAuthority(id)).instance;
    const replacement = await archive(root, '0.1.0-alpha.2');
    events.length = 0;
    stopFails = true;
    await assert.rejects(admission.install(replacement), { code: 'STOP_FAILED' });
    const failed = (await store.readAuthority(id)).instance;
    assert.equal(failed.packageDigest, original.packageDigest, 'failed cleanup must preserve the old package');
    assert.equal(
      failed.activationState,
      activationState,
      'failed maintenance must preserve the owner intent for retry',
    );
    assert.equal(failed.runtimeState, 'crashed');
    assert.deepEqual(events, [['stop', original.packageDigest]], 'failed cleanup must not start a replacement');

    const installed = await admission.install(replacement);
    const after = (await store.readAuthority(id)).instance;
    assert.equal(installed.pluginInstanceId, id);
    assert.notEqual(installed.packageDigest, original.packageDigest);
    assert.equal(after.packageDigest, installed.packageDigest);
    assert.equal(after.installedAt, before.installedAt);
    assert.equal(after.activationState, activationState);
    assert.equal(after.runtimeState, activationState === 'enabled' ? 'healthy' : 'stopped');
    const expected = [
      ['stop', original.packageDigest],
      ['stop', original.packageDigest],
    ];
    if (activationState === 'enabled') expected.push(['start', installed.packageDigest]);
    assert.deepEqual(events, expected, 'only a successful cleanup may replace and resume the same instance');
  });
}
