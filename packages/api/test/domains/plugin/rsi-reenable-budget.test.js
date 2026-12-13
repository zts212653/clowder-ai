import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { tarArchive } from '../../../scripts/bundled-plugin-artifacts.mjs';
import { ModulePluginRuntime } from '../../../dist/domains/plugin/builtin-runtime/carriers/module-plugin-runtime.js';
import { BundledPluginRuntimeCarrier } from '../../../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { PluginRuntimeCarrierRouter } from '../../../dist/domains/plugin/carrier/runtime-carrier.js';
import { pluginResourceRoot } from '../../../dist/domains/plugin/declared/declared-resource-paths.js';
import {
  FilesystemBuiltinPluginPackageMaterializer,
  HostInventoryControlPlane,
  LocalPluginPackageAdmission,
  MemoryPluginInventoryStore,
} from '../../../dist/domains/plugin/index.js';
import { fileBasedMcpIO } from '../../../dist/config/capabilities/capability-mcp-service.js';

// A locally installed portal still contributes both an MCP server and a skill.
async function portalFixture(root) {
  const archive = join(root, 'portal.tgz');
  const version = '1.0.0';
  const contributions = [
    { type: 'mcp', id: 'portal', runtime: { transport: 'stdio', entrypoint: 'dist/mcp.js' } },
    { type: 'skill', id: 'portal', path: 'skills/portal' },
  ];
  const manifest = {
    pluginId: 'test.portal',
    name: 'Portal fixture',
    version,
    contractVersion: '0.4.0-candidate.0',
    runtime: { transport: 'builtin', entrypoint: 'dist/index.js' },
    features: [{
      id: 'portal', name: 'Portal', resources: [],
      contributions: contributions.map(({ type, id }) => ({ type, id })),
    }],
    contributions,
  };
  const files = {
    'plugin.yaml': JSON.stringify(manifest),
    'package.json': JSON.stringify({ name: '@clowder-ai/fixture-portal', version, type: 'module' }),
    'dist/index.js': 'export default { create() { return { start() { return { actions: {}, stop() {} }; } }; } };',
    'dist/mcp.js': 'export {};',
    'skills/portal/SKILL.md': '# Portal fixture\n',
  };
  const entries = Object.entries(files).map(([name, data]) => ({ name: 'package/' + name, bytes: Buffer.from(data) }));
  await writeFile(archive, gzipSync(tarArchive(entries)));
  return archive;
}
const REENABLE_BUDGET_MS = 5_000;

test(
  'disable -> re-enable of a locally installed portal converges under the 5s budget',
  { timeout: 180_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'rsi-reenable-budget-'));
    try {
      const packagesRoot = join(root, 'packages');
      await mkdir(packagesRoot, { recursive: true });
      const store = new MemoryPluginInventoryStore();
      const inventory = new HostInventoryControlPlane(store, { createInstanceId: () => 'pi_rsi_reenable' });
      const installed = await new LocalPluginPackageAdmission({ inventory, packagesRoot }).install({
        kind: 'local-archive',
        path: await portalFixture(root),
      });
      const id = installed.pluginInstanceId;
      await store.transaction(async (transaction) => {
        const current = await transaction.instances.get(id);
        await transaction.instances.put({
          ...current,
          activationState: 'enabled',
          runtimeState: 'stopped',
          configReadiness: 'ready',
        });
      });

      const projectRoot = join(root, 'project');
      await mkdir(join(projectRoot, '.cat-cafe'), { recursive: true });
      await writeFile(join(projectRoot, '.cat-cafe', 'capabilities.json'), '{"version":2,"capabilities":[]}\n');
      const materializer = new FilesystemBuiltinPluginPackageMaterializer({ packagesRoot });
      const resources = {
        projectRoot,
        resourcesRoot: join(root, 'resources'),
        persistCapabilities: true,
        mcpConfigIO: fileBasedMcpIO(projectRoot),
        packages: {
          resolveInstalledPackage: async () => {
            throw new Error('named archive must use its verified materializer');
          },
        },
        mcpPackages: materializer,
        configuration: { readConfig: async () => undefined, readSecret: async () => undefined },
      };
      const moduleRuntime = new ModulePluginRuntime({
        packages: {
          resolveInstalledPackage: async () => {
            throw new Error('named archive must use its verified materializer');
          },
        },
        materializer,
        configuration: resources.configuration,
        dataDirectoryParent: join(root, 'plugin-data'),
        log: () => {},
      });
      const router = new PluginRuntimeCarrierRouter(store, resources);
      router.register(
        new BundledPluginRuntimeCarrier({ inventory: store, runtimes: [moduleRuntime], now: () => Date.now() }),
      );

      await router.start(id);
      const resourceRoot = pluginResourceRoot({ projectRoot, resourcesRoot: resources.resourcesRoot }, 'test.portal');
      assert.equal(existsSync(resourceRoot), true, 'enable must materialize the declared resources');

      const stopStarted = performance.now();
      await router.stop(id, 'owner_disabled');
      const stopMs = performance.now() - stopStarted;
      assert.equal(
        existsSync(resourceRoot),
        true,
        'disable must revoke publication but retain the content-addressed materialization',
      );

      await store.transaction(async (transaction) => {
        const current = await transaction.instances.get(id);
        await transaction.instances.put({
          ...current,
          activationState: 'enabled',
          runtimeState: 'stopped',
          lifecycleRevision: current.lifecycleRevision + 1,
        });
      });
      const reenableStarted = performance.now();
      await router.start(id);
      const reenableMs = performance.now() - reenableStarted;
      assert.ok(
        reenableMs < REENABLE_BUDGET_MS,
        `disable (${Math.round(stopMs)}ms) -> re-enable took ${Math.round(reenableMs)}ms, budget ${REENABLE_BUDGET_MS}ms`,
      );
      await router.stopAll('test_cleanup');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
