import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { MessageChannel } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BundledPluginRuntimeCarrier } from '../../../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { ModulePluginRuntime } from '../../../dist/domains/plugin/builtin-runtime/carriers/module-plugin-runtime.js';
import { PluginRuntimeCarrierRouter } from '../../../dist/domains/plugin/carrier/runtime-carrier.js';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { loadExecutionDefinition } from '../../../dist/domains/plugin/execution-worker/module-loader.js';
import { ExecutionRpcPeer } from '../../../dist/domains/plugin/execution-worker/rpc-peer.js';
import { snapshotInventoryFixture } from '../../helpers/snapshot-inventory-fixture.js';

const moduleSource = `
import { isMainThread, threadId } from 'node:worker_threads';
const execution = () => ({ isMainThread, threadId, pid: process.pid });
export default {
  create() {
    return {
      async start(host) {
        const started = execution();
        return {
          actions: {
            inspect: async () => started,
            crash: async () => process.exit(27),
            uncaught: async () => {
              setTimeout(() => {
                throw new Error('secret-token-should-not-leak');
              }, 5);
              await new Promise(() => {});
            },
            waitConfig: async () => host.config.get('WAIT'),
          },
          stop() {},
        };
      },
      async settings() {
        return {
          actions: {
            'self.crash': async () => process.exit(31),
          },
          dispose() {},
        };
      },
    };
  },
};
`;

const sharedServerSource = `
import { threadId } from 'node:worker_threads';
import { Server } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/index.js'))};
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/types.js'))};
export function create() {
  const server = new Server({ name: 'isolated-fixture', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'worker_info', inputSchema: { type: 'object' } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ threadId, pid: process.pid }) }],
  }));
  return server;
}
`;

async function createModulePackage(t, label) {
  const rootDir = await mkdtemp(join(tmpdir(), `worker-isolation-${label}-`));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  await mkdir(join(rootDir, 'dist'));
  await writeFile(join(rootDir, 'package.json'), '{"type":"module"}');
  await writeFile(join(rootDir, 'dist/plugin.js'), moduleSource);
  await writeFile(join(rootDir, 'dist/server.js'), sharedServerSource);
  return { rootDir, entrypoint: join(rootDir, 'dist/plugin.js') };
}

function makeManifest(pluginId) {
  return {
    pluginId,
    name: `Fixture ${pluginId}`,
    version: '0.1.0',
    contractVersion: '0.1.0',
    features: [{ id: 'main', name: 'Main', resources: [], capabilities: [] }],
    runtime: { transport: 'builtin', entrypoint: 'dist/plugin.js' },
    test: { action: { method: 'self.crash', params: {} } },
    configuration: [{ key: 'WAIT', label: 'Wait', kind: 'string', required: false }],
    contributions: [
      {
        type: 'mcp',
        id: 'ordinary',
        runtime: { transport: 'stdio', entrypoint: 'dist/server.js' },
        sharedFactory: { module: 'dist/server.js', export: 'create' },
      },
    ],
  };
}

function makePackageRecord(pluginId, packageDigest) {
  const manifest = makeManifest(pluginId);
  return {
    pluginId,
    version: manifest.version,
    contractVersion: manifest.contractVersion,
    packageDigest,
    manifest,
    signalSchemas: {},
    packageState: 'installed',
    verifiedAt: 1,
    updatedAt: 1,
  };
}

test(
  'ModuleExecutionWorker isolates each installation in its own Worker thread and logs disconnect diagnostics',
  { timeout: 20000 },
  async (t) => {
    const pkg = await createModulePackage(t, 'direct');
    const logs = [];
    const worker = new ModuleExecutionWorker('thread', {
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });
    const loadedA = await loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const loadedB = await loadExecutionDefinition(worker, 'plugin-b', pkg.entrypoint, makeManifest('dev.clowder.b'));
    t.after(async () => {
      await worker.closeAll().catch(() => {});
    });

    const activeA = await loadedA.definition.start(loadedA.lease.retain({ config: { get: async () => undefined } }));
    const activeB = await loadedB.definition.start(loadedB.lease.retain({ config: { get: async () => undefined } }));

    const infoA = await activeA.actions.inspect();
    const infoB = await activeB.actions.inspect();
    assert.equal(infoA.isMainThread, false);
    assert.equal(infoB.isMainThread, false);
    assert.notEqual(infoA.threadId, infoB.threadId, 'each installation must run in its own isolated Worker thread');

    // Crash Plugin A's worker and verify Plugin B survives completely unaffected.
    await assert.rejects(activeA.actions.crash(), /Execution worker exited/);
    const completionA = await loadedA.lease.completion;
    assert.ok(completionA instanceof Error);
    assert.equal(loadedA.lease.exited, true);
    assert.equal(loadedB.lease.exited, false, 'Plugin B lease must remain healthy when Plugin A exits');
    assert.deepEqual(await activeB.actions.inspect(), infoB, 'Plugin B must remain callable on its original Worker');

    assert.ok(
      logs.some((entry) => entry.level === 'warn' && entry.fields?.pluginInstanceId === 'plugin-a'),
      'disconnect/exit reason must be logged with installation identity for diagnostics',
    );

    // Close failed Plugin A lease and re-spawn a fresh Worker for Plugin A without disturbing Plugin B.
    await loadedA.lease.close();
    const reloadedA = await loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const restartedA = await reloadedA.definition.start(
      reloadedA.lease.retain({ config: { get: async () => undefined } }),
    );
    const infoA2 = await restartedA.actions.inspect();
    assert.notEqual(infoA2.threadId, infoA.threadId, 'restarted Plugin A must get a fresh Worker thread');
    assert.notEqual(infoA2.threadId, infoB.threadId, 'restarted Plugin A must stay isolated from Plugin B');
    assert.deepEqual(await activeB.actions.inspect(), infoB);

    // closeAll cleanly tears down every isolated installation worker.
    await worker.closeAll();
    assert.equal(reloadedA.lease.peer.closed, true);
    assert.equal(loadedB.lease.peer.closed, true);
  },
);

test(
  'uncaught exception in Plugin A does not kill Plugin B and preserves safe diagnostics',
  { timeout: 20000 },
  async (t) => {
    const pkg = await createModulePackage(t, 'uncaught');
    const logs = [];
    const worker = new ModuleExecutionWorker('thread', {
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });
    const loadedA = await loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const loadedB = await loadExecutionDefinition(worker, 'plugin-b', pkg.entrypoint, makeManifest('dev.clowder.b'));
    t.after(async () => {
      await worker.closeAll().catch(() => {});
    });

    const activeA = await loadedA.definition.start(loadedA.lease.retain({ config: { get: async () => undefined } }));
    const activeB = await loadedB.definition.start(loadedB.lease.retain({ config: { get: async () => undefined } }));
    const infoB = await activeB.actions.inspect();

    await assert.rejects(activeA.actions.uncaught());
    assert.ok((await loadedA.lease.completion) instanceof Error);
    assert.equal(loadedB.lease.exited, false);
    assert.deepEqual(await activeB.actions.inspect(), infoB);

    const diagLog = logs.find((entry) => entry.level === 'warn' && entry.fields?.pluginInstanceId === 'plugin-a');
    assert.ok(diagLog, 'uncaught worker exit must emit a diagnostic warning');
    assert.ok(
      !JSON.stringify(diagLog).includes('secret-token-should-not-leak'),
      'diagnostic logs must not leak raw untrusted plugin error text',
    );
  },
);

test('ExecutionRpcPeer forwards exact transport disconnect reason to onTransportClose', async () => {
  const { port1, port2 } = new MessageChannel();
  const seen = [];
  const peer = new ExecutionRpcPeer(port1, {
    onTransportClose: async (reason) => {
      seen.push(reason);
      return new Error(`terminated: ${reason.message}`);
    },
  });
  const closed = new Promise((resolve) => peer.onClose(resolve));
  port2.close();
  const error = await closed;
  assert.equal(seen.length, 1);
  assert.match(seen[0].message, /Execution lease closed/);
  assert.match(error.message, /Execution lease closed/);
});

test(
  'saturating Plugin A business request capacity does not block Plugin B on the same ModuleExecutionWorker',
  { timeout: 20000 },
  async (t) => {
    const pkg = await createModulePackage(t, 'capacity');
    const worker = new ModuleExecutionWorker('thread');
    const loadedA = await loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const loadedB = await loadExecutionDefinition(worker, 'plugin-b', pkg.entrypoint, makeManifest('dev.clowder.b'));
    t.after(async () => {
      await worker.closeAll().catch(() => {});
    });

    let entered = 0;
    const allEntered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const activeA = await loadedA.definition.start(
      loadedA.lease.retain({
        config: {
          get: async () => {
            if (++entered === 64) allEntered.resolve();
            await release.promise;
            return 'ok';
          },
        },
      }),
    );
    const activeB = await loadedB.definition.start(loadedB.lease.retain({ config: { get: async () => 'b-ok' } }));

    const floodA = Promise.allSettled(Array.from({ length: 64 }, () => activeA.actions.waitConfig()));
    await allEntered.promise;
    try {
      // Plugin A's 65th business request is rejected as busy, while Plugin B stays responsive.
      await assert.rejects(activeA.actions.waitConfig(), /capacity is busy/);
      assert.equal(await activeB.actions.waitConfig(), 'b-ok');
    } finally {
      release.resolve();
      await floodA;
    }
  },
);

test(
  'ModulePluginRuntime isolates module installations, shared MCP factories, dormant settings, and cleans up on shutdown',
  { timeout: 20000 },
  async (t) => {
    const pkg = await createModulePackage(t, 'runtime');
    const hostRoot = await mkdtemp(join(tmpdir(), 'worker-isolation-host-'));
    t.after(() => rm(hostRoot, { recursive: true, force: true }));

    const recordA = makePackageRecord('dev.clowder.isolated-a', 'digest-a');
    const recordB = makePackageRecord('dev.clowder.isolated-b', 'digest-b');
    const recordADormant = makePackageRecord('dev.clowder.isolated-a', 'digest-a-v2');
    const records = new Map([
      [recordA.packageDigest, recordA],
      [recordB.packageDigest, recordB],
      [recordADormant.packageDigest, recordADormant],
    ]);

    const instances = [
      {
        pluginInstanceId: 'plugin-a',
        pluginId: recordA.pluginId,
        packageDigest: recordA.packageDigest,
        lifecycleState: 'installed',
        activationState: 'enabled',
        configReadiness: 'ready',
        runtimeState: 'stopped',
        lifecycleRevision: 1,
      },
      {
        pluginInstanceId: 'plugin-b',
        pluginId: recordB.pluginId,
        packageDigest: recordB.packageDigest,
        lifecycleState: 'installed',
        activationState: 'enabled',
        configReadiness: 'ready',
        runtimeState: 'stopped',
        lifecycleRevision: 1,
      },
    ];

    const inventory = snapshotInventoryFixture({
      snapshot: async () => structuredClone({ instances, packages: [...records.values()] }),
      transaction: async (work) =>
        work({
          instances: {
            get: (id) => instances.find((instance) => instance.pluginInstanceId === id),
            put: (next) =>
              Object.assign(
                instances.find((instance) => instance.pluginInstanceId === next.pluginInstanceId),
                next,
              ),
          },
        }),
    });

    const logs = [];
    const runtime = new ModulePluginRuntime({
      packages: {
        resolveInstalledPackage: async (digest) => ({
          rootDir: pkg.rootDir,
          manifest: records.get(digest).manifest,
          verifyIntegrity: async () => {},
          release: async () => {},
        }),
      },
      configuration: { readConfig: async () => undefined, readSecret: async () => undefined },
      dataDirectoryParent: join(hostRoot, 'plugin-data'),
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });

    let config = { version: 2, capabilities: [] };
    const resources = {
      projectRoot: hostRoot,
      packages: {
        resolveInstalledPackage: async (digest) => ({
          rootDir: pkg.rootDir,
          manifest: records.get(digest).manifest,
          verifyIntegrity: async () => {},
          release: async () => {},
        }),
      },
      configuration: { resolve: async () => ({}) },
      mcpConfigIO: {
        readConfig: async () => config,
        withLock: async (run) => run(),
        writeAndRegenCli: async (next) => {
          config = next;
        },
      },
      persistCapabilities: false,
    };

    const router = new PluginRuntimeCarrierRouter(inventory, resources);
    router.register(new BundledPluginRuntimeCarrier({ inventory, runtimes: [runtime], now: () => 2452 }));
    t.after(() => router.stopAll('test_cleanup'));

    const handleA = await router.start('plugin-a');
    const handleB = await router.start('plugin-b');
    let closedB = false;
    void handleB.closed.then(() => {
      closedB = true;
    });

    const infoA = await router.invoke('plugin-a', 'inspect', {});
    const infoB = await router.invoke('plugin-b', 'inspect', {});
    assert.notEqual(infoA.threadId, infoB.threadId, 'Plugin A and Plugin B must run on distinct Worker threads');

    // Verify shared MCP factory runs on its own installation's Worker thread.
    const factoryB = await runtime.resolveMcpFactory('plugin-b', 'ordinary');
    const serverB = factoryB({ invoke: async () => ({}) });
    const clientB = new Client({ name: 'test-client-b', version: '1' });
    const [clientTransportB, serverTransportB] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await clientB.close().catch(() => {});
      await serverB.close().catch(() => {});
    });
    await serverB.connect(serverTransportB);
    await clientB.connect(clientTransportB);
    const mcpBefore = JSON.parse((await clientB.callTool({ name: 'worker_info', arguments: {} })).content[0].text);
    assert.equal(mcpBefore.threadId, infoB.threadId);

    // Crashing dormant settings probe for another digest of Plugin A must not disturb live Plugin A or Plugin B.
    await assert.rejects(
      runtime.invokeSettings({
        pluginInstanceId: 'plugin-a',
        packageRecord: recordADormant,
        method: 'self.crash',
        params: {},
        assertCurrent: async () => {},
      }),
      /Execution worker exited/,
    );
    assert.deepEqual(await router.invoke('plugin-a', 'inspect', {}), infoA);
    assert.deepEqual(await router.invoke('plugin-b', 'inspect', {}), infoB);

    // Now crash Plugin A itself: ONLY Plugin A fails while Plugin B and Plugin B's shared MCP stay healthy.
    const crashed = await router.attemptInvoke('plugin-a', 'crash', {});
    assert.equal(crashed.status, 'failed');
    await handleA.closed;
    await wait(20);

    assert.equal(instances[0].runtimeState, 'crashed');
    assert.equal(instances[1].runtimeState, 'healthy', 'Plugin B must remain healthy after Plugin A crashes');
    assert.equal(instances[1].lastRuntimeError, undefined);
    assert.equal(closedB, false);
    assert.deepEqual(await router.invoke('plugin-b', 'inspect', {}), infoB);
    const mcpAfter = JSON.parse((await clientB.callTool({ name: 'worker_info', arguments: {} })).content[0].text);
    assert.equal(mcpAfter.threadId, infoB.threadId, 'Plugin B shared MCP server must remain operational');
    assert.ok(
      logs.some((entry) => entry.level === 'warn' && entry.fields?.pluginInstanceId === 'plugin-a'),
      'Plugin A crash must be logged with installation identity',
    );

    // Restart Plugin A cleanly and verify fresh Worker without affecting Plugin B.
    const restartedA = await router.start('plugin-a');
    const infoA2 = await router.invoke('plugin-a', 'inspect', {});
    assert.notEqual(infoA2.threadId, infoA.threadId);
    assert.notEqual(infoA2.threadId, infoB.threadId);
    assert.deepEqual(await router.invoke('plugin-b', 'inspect', {}), infoB);

    // Host shutdown cleanly terminates all per-installation workers.
    await router.stopAll('host_shutdown');
    await Promise.all([restartedA.closed, handleB.closed]);
    assert.equal(instances[0].runtimeState, 'stopped');
    assert.equal(instances[1].runtimeState, 'stopped');
  },
);

test(
  'unclosed failed lease blocks only its own installation and concurrent close/re-lease stays race-free',
  { timeout: 20000 },
  async (t) => {
    const pkg = await createModulePackage(t, 'edges');
    const worker = new ModuleExecutionWorker('thread');
    t.after(() => worker.closeAll().catch(() => {}));

    const loadedA = await loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const activeA = await loadedA.definition.start(loadedA.lease.retain({ config: { get: async () => undefined } }));
    await assert.rejects(activeA.actions.crash(), /Execution worker exited/);
    await loadedA.lease.completion;

    // Before closing plugin-a's exited lease, only plugin-a is rejected; plugin-b can still lease a fresh worker.
    await assert.rejects(worker.lease('plugin-a'), /Close exited execution leases before starting a new generation/);
    const loadedB = await loadExecutionDefinition(worker, 'plugin-b', pkg.entrypoint, makeManifest('dev.clowder.b'));
    const activeB = await loadedB.definition.start(loadedB.lease.retain({ config: { get: async () => undefined } }));
    const infoB = await activeB.actions.inspect();
    assert.equal(infoB.isMainThread, false);

    // Close plugin-a's exited lease, start a fresh lease, then race close() against an immediate re-lease().
    await loadedA.lease.close();
    const secondA = await loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const closing = secondA.lease.close();
    const racedA = loadExecutionDefinition(worker, 'plugin-a', pkg.entrypoint, makeManifest('dev.clowder.a'));
    const [, thirdA] = await Promise.all([closing, racedA]);
    const activeA3 = await thirdA.definition.start(thirdA.lease.retain({ config: { get: async () => undefined } }));
    const infoA3 = await activeA3.actions.inspect();
    assert.notEqual(infoA3.threadId, infoB.threadId);
    assert.deepEqual(await activeB.actions.inspect(), infoB);

    await worker.closeAll();
  },
);
