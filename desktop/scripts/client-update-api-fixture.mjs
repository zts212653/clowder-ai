// Test-only API child for the cross-repository smoke test. Exercise archive
// admission, the real execution worker and the private Desktop IPC listener.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { BundledPluginRuntimeCarrier } from '../../packages/api/dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { ModulePluginRuntime } from '../../packages/api/dist/domains/plugin/builtin-runtime/carriers/module-plugin-runtime.js';
import { PluginRuntimeCarrierRouter } from '../../packages/api/dist/domains/plugin/carrier/runtime-carrier.js';
import { FilesystemVerifiedPluginPackageLocator } from '../../packages/api/dist/domains/plugin/external-runtime/filesystem-package-locator.js';
import { listenForClientUpdates } from '../../packages/api/dist/domains/plugin/host-surface/neutral/client-updates.js';
import {
  ExternalPluginLifecycleService,
  HostInventoryControlPlane,
  LocalPluginPackageAdmission,
  MemoryPluginInventoryStore,
} from '../../packages/api/dist/domains/plugin/index.js';

const [directory, provider] = process.argv.slice(2);
const packagesRoot = join(directory, 'packages');
const packages = new FilesystemVerifiedPluginPackageLocator(packagesRoot);
const inventory = new MemoryPluginInventoryStore();
const admission = new LocalPluginPackageAdmission({
  inventory: new HostInventoryControlPlane(inventory),
  packagesRoot,
});
const { pluginInstanceId, packageDigest } = await admission.install({ kind: 'local-archive', path: provider });
const current = async () => (await inventory.readAuthority(pluginInstanceId)).instance;
const { packageRecord } = await inventory.readAuthority(pluginInstanceId);
assert.equal(packageRecord.packageDigest, packageDigest);
assert.equal(packageRecord.provenance.kind, 'local-archive');
let config = {};
const configuration = {
  readConfig: async (_, key) => config[key],
  readSecret: async (_, key) => config[key],
};
const runtime = new ModulePluginRuntime({
  packages,
  configuration,
  dataDirectoryParent: join(directory, 'data'),
  log: () => {},
});
const router = new PluginRuntimeCarrierRouter(inventory, undefined, { packages, configuration });
router.register(new BundledPluginRuntimeCarrier({ inventory, runtimes: [runtime] }));
const lifecycle = new ExternalPluginLifecycleService({ store: inventory, supervisor: router });
const detach = listenForClientUpdates(inventory, configuration, runtime);
process.on('message', async (message) => {
  if (message.type !== 'fixture:configure') return;
  config = message.config;
  if (runtime.operationActivationSignal(pluginInstanceId)) {
    const instance = await current();
    await inventory.transaction(({ instances }) =>
      instances.put({ ...instance, lifecycleRevision: instance.lifecycleRevision + 1 }),
    );
    await runtime.configRefresh(pluginInstanceId);
  } else {
    const prepared = await lifecycle.prepare(pluginInstanceId, (await current()).lifecycleRevision);
    await lifecycle.enable(pluginInstanceId, prepared.lifecycleRevision);
    assert.equal((await current()).activationState, 'enabled');
  }
  process.send({ type: 'fixture:configured' });
});
process.once('disconnect', async () => {
  detach();
  if ((await current()).activationState === 'enabled')
    await lifecycle.disable(pluginInstanceId, (await current()).lifecycleRevision);
  await packages.clearRetained();
});
process.send({ type: 'fixture:ready' });
