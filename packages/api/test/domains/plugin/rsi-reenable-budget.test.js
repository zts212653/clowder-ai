import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fileBasedMcpIO } from '../../../dist/config/capabilities/capability-mcp-service.js';
import { BundledPluginRuntimeCarrier } from '../../../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { ModulePluginRuntime } from '../../../dist/domains/plugin/builtin-runtime/carriers/module-plugin-runtime.js';
import { PluginRuntimeCarrierRouter } from '../../../dist/domains/plugin/carrier/runtime-carrier.js';
import { pluginResourceRoot } from '../../../dist/domains/plugin/declared/declared-resource-paths.js';
import { packageDirectoryName } from '../../../dist/domains/plugin/external-runtime/filesystem-package-locator.js';
import {
  FilesystemBuiltinPluginPackageMaterializer,
  HostInventoryControlPlane,
  LocalPluginPackageAdmission,
  MemoryPluginInventoryStore,
} from '../../../dist/domains/plugin/index.js';
import { tarArchive } from '../../../scripts/bundled-plugin-artifacts.mjs';

const REENABLE_BUDGET_MS = 5_000;

// A locally installed portal still contributes both an MCP server and a skill.
function rsiArchive() {
  const version = '0.1.0-alpha.0';
  const contributions = [
    { type: 'mcp', id: 'rsi-lab', runtime: { transport: 'stdio', entrypoint: 'dist/mcp.js' } },
    { type: 'skill', id: 'rsi-lab-portal', path: 'skills/rsi-lab-portal' },
  ];
  const manifest = {
    pluginId: 'official.rsi-lab-portal',
    version,
    contractVersion: '0.4.0-candidate.0',
    name: 'RSI Lab Portal',
    runtime: { transport: 'builtin', entrypoint: 'dist/index.js' },
    features: [
      {
        id: 'rsi-lab',
        name: 'RSI Lab',
        resources: [],
        contributions: contributions.map(({ type, id }) => ({ type, id })),
      },
    ],
    contributions,
  };
  const files = {
    'package.json': JSON.stringify({ name: '@clowder-ai/rsi-lab-portal', version, type: 'module' }),
    'plugin.yaml': JSON.stringify(manifest),
    'dist/index.js': 'export default { create: () => ({ start: async () => ({ actions: {}, async stop() {} }) }) };',
    'dist/mcp.js': 'export {};',
    'skills/rsi-lab-portal/SKILL.md': '---\nname: rsi-lab-portal\ndescription: RSI Lab fixture\n---\n# RSI Lab\n',
  };
  return gzipSync(
    tarArchive(Object.entries(files).map(([name, data]) => ({ name: `package/${name}`, bytes: Buffer.from(data) }))),
  );
}

test(
  'disable -> re-enable of a locally installed optional RSI Lab archive converges under the 5s budget',
  { timeout: 180_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'rsi-reenable-budget-'));
    try {
      const packagesRoot = join(root, 'packages');
      await mkdir(packagesRoot, { recursive: true });
      const store = new MemoryPluginInventoryStore();
      const inventory = new HostInventoryControlPlane(store, { createInstanceId: () => 'pi_rsi_reenable' });
      const archivePath = join(root, 'portal.tgz');
      await writeFile(archivePath, rsiArchive());
      const installed = await new LocalPluginPackageAdmission({ inventory, packagesRoot }).install({
        kind: 'local-archive',
        path: archivePath,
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
      const resourceRoot = pluginResourceRoot(
        { projectRoot, resourcesRoot: resources.resourcesRoot },
        'official.rsi-lab-portal',
      );
      assert.ok((await stat(resourceRoot)).isDirectory(), 'enable must materialize the declared resources');
      const skill = join(
        resourceRoot,
        packageDirectoryName(installed.packageDigest),
        'skills',
        'rsi-lab-portal',
        'SKILL.md',
      );
      const original = await stat(skill, { bigint: true });

      const stopStarted = performance.now();
      await router.stop(id, 'owner_disabled');
      const stopMs = performance.now() - stopStarted;
      assert.equal(
        (await stat(skill, { bigint: true })).ino,
        original.ino,
        'disable must retain the materialized skill',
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
      assert.equal(
        (await stat(skill, { bigint: true })).ino,
        original.ino,
        're-enable must reuse the materialized skill',
      );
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
