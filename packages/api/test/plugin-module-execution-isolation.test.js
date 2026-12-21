import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { BundledPluginRuntimeCarrier } from '../dist/domains/plugin/builtin-runtime/carriers/bundled-runtime-carrier.js';
import { ModulePluginRuntime } from '../dist/domains/plugin/builtin-runtime/carriers/module-plugin-runtime.js';
import { PluginRuntimeCarrierRouter } from '../dist/domains/plugin/carrier/runtime-carrier.js';
import { snapshotInventoryFixture } from './helpers/snapshot-inventory-fixture.js';

const source = `
import { Readable } from 'node:stream';
import { isMainThread, threadId } from 'node:worker_threads';
const execution = () => ({ isMainThread, threadId, pid: process.pid });
export default {
  create() {
    return {
      async start(host) {
        const started = execution();
        return { actions: {
          inspect: async () => started,
          chunks: async () => Readable.from([Buffer.from('native-process-bytes')], { objectMode: false }),
          async waitForAbort(_input, { signal }) {
            await host.log('info', 'IPC cancellation witness');
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            return signal.reason.message;
          },
        }, stop() {} };
      },
      async settings() {
        return { actions: { 'self.test': async () => execution() }, dispose() {} };
      },
      async preUninstall(host) { host.log('info', 'preUninstall', execution()); },
      async uninstall(host) { host.log('info', 'uninstall', execution()); }
    };
  }
};
`;
const sharedSource = `
import { isMainThread, threadId } from 'node:worker_threads';
export function create() {
  return {
    async connect(transport) {
      await transport.send({ jsonrpc: '2.0', method: 'notifications/execution', params: {
        isMainThread, threadId, pid: process.pid, sessionId: isMainThread ? undefined : transport.sessionId
      } });
    },
    async close() {}
  };
}
`;

async function fixture(t, moduleSource = source, nativeAddon = false) {
  const rootDir = await mkdtemp(join(tmpdir(), 'task229-module-execution-'));
  await mkdir(join(rootDir, 'dist'));
  await writeFile(join(rootDir, 'package.json'), '{"type":"module"}');
  await writeFile(join(rootDir, 'dist/plugin.js'), moduleSource);
  await writeFile(join(rootDir, 'dist/server.js'), sharedSource);
  if (nativeAddon) await writeFile(join(rootDir, 'dist/fixture.node'), '');
  const manifest = {
    pluginId: 'dev.clowder.execution-fixture',
    name: 'Execution fixture',
    version: '0.1.0',
    contractVersion: '0.1.0',
    features: [{ id: 'main', name: 'Main', resources: [], capabilities: [] }],
    runtime: { transport: 'builtin', entrypoint: 'dist/plugin.js' },
    test: { action: { method: 'self.test', params: {} } },
    contributions: [
      {
        type: 'mcp',
        id: 'ordinary',
        runtime: { transport: 'stdio', entrypoint: 'dist/server.js' },
        sharedFactory: { module: 'dist/server.js', export: 'create' },
      },
    ],
  };
  const record = {
    pluginId: manifest.pluginId,
    version: manifest.version,
    contractVersion: manifest.contractVersion,
    packageDigest: 'execution-fixture-digest',
    manifest,
    signalSchemas: {},
    packageState: 'installed',
    verifiedAt: 1,
    updatedAt: 1,
  };
  const events = [];
  const records = new Map([[record.packageDigest, record]]);
  const runtime = new ModulePluginRuntime({
    packages: {
      resolveInstalledPackage: async (digest) => ({
        rootDir,
        manifest: records.get(digest).manifest,
        verifyIntegrity: async () => {},
        release: async () => {},
      }),
    },
    configuration: { readConfig: async () => undefined, readSecret: async () => undefined },
    dataDirectoryParent: join(rootDir, 'host-data'),
    log: (_level, message, fields) => events.push({ message, fields }),
  });
  t.after(async () => {
    await runtime.stop('instance', 'test-finished');
    await rm(rootDir, { recursive: true, force: true });
  });
  return { runtime, record, records, events, rootDir };
}

test(
  'isolated Worker exit revokes only the crashed installation publications while sibling plugins stay healthy',
  { timeout: 20000 },
  async (t) => {
    const crashingSource = source.replace(
      'inspect: async () => started',
      'inspect: async () => started, crash: async () => process.exit(27)',
    );
    assert.notEqual(crashingSource, source, 'the fixture must inject the crashing action');
    const { runtime, record, records, rootDir } = await fixture(t, crashingSource);
    // No shared factory is needed: this test exercises the actual module leases and
    // the Host launch lifecycle, without a provider or any external service.
    delete record.manifest.contributions[0].sharedFactory;
    const second = structuredClone(record);
    second.packageDigest = 'second-execution-fixture-digest';
    second.pluginId = second.manifest.pluginId = `${record.pluginId}.second`;
    records.set(second.packageDigest, second);
    const hostRoot = await mkdtemp(join(tmpdir(), 'issue1978-host-'));
    t.after(() => rm(hostRoot, { recursive: true, force: true }));
    const instances = ['instance', 'second'].map((pluginInstanceId, index) => ({
      pluginInstanceId,
      pluginId: index === 0 ? record.pluginId : second.pluginId,
      packageDigest: index === 0 ? record.packageDigest : second.packageDigest,
      lifecycleState: 'installed',
      activationState: 'enabled',
      configReadiness: 'ready',
      runtimeState: 'stopped',
      lifecycleRevision: 1,
    }));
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
    let config = { version: 2, capabilities: [] };
    const resources = {
      projectRoot: hostRoot,
      packages: {
        resolveInstalledPackage: async (digest) => ({
          rootDir,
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
    const released = [];
    const router = new PluginRuntimeCarrierRouter(inventory, resources, {
      packages: resources.packages,
      configuration: resources.configuration,
      agentSessionProviders: {
        activate:
          async ({ instance }) =>
          async () => {
            released.push(instance.pluginInstanceId);
          },
      },
    });
    router.register(new BundledPluginRuntimeCarrier({ inventory, runtimes: [runtime], now: () => 1978 }));
    t.after(() => router.stopAll('test_cleanup'));
    const [firstHandle, secondHandle] = await Promise.all(
      instances.map(({ pluginInstanceId }) => router.start(pluginInstanceId)),
    );
    const view = await router.resolveMemberMcpView();
    assert.equal(view.entries.length, 2);
    assert.ok(view.entries.every((entry) => entry.isCurrent()));
    const token = router.nativeActions.environment('instance', 'ordinary').CLOWDER_PLUGIN_ACTION_TOKEN;
    const secondToken = router.nativeActions.environment('second', 'ordinary').CLOWDER_PLUGIN_ACTION_TOKEN;
    assert.ok(router.nativeActions.target(token));
    assert.ok(router.nativeActions.target(secondToken));
    const firstCompletion = runtime.completion('instance');
    const firstInfo = await router.invoke('instance', 'inspect', {});
    const secondInfo = await router.invoke('second', 'inspect', {});
    assert.equal(firstInfo.isMainThread, false);
    assert.equal(secondInfo.isMainThread, false);
    assert.notEqual(firstInfo.threadId, secondInfo.threadId, 'each installation must run on its own isolated Worker');
    const crashedAction = await router.attemptInvoke('instance', 'crash', {});
    assert.equal(crashedAction.status, 'failed');
    assert.equal(crashedAction.effect, 'unknown', 'an entered action is never safe to replay after Worker exit');
    assert.ok((await firstCompletion) instanceof Error);
    const firstEntry = view.entries.find((entry) => entry.capabilityId === `plugin:${record.pluginId}:ordinary`);
    const secondEntry = view.entries.find((entry) => entry.capabilityId === `plugin:${second.pluginId}:ordinary`);
    const currentAtExit = firstEntry?.isCurrent();
    await firstHandle.closed;
    assert.deepEqual(
      {
        currentAtExit,
        firstCurrent: firstEntry?.isCurrent(),
        secondCurrent: secondEntry?.isCurrent(),
        tokenActive: Boolean(router.nativeActions.target(token)),
        secondTokenActive: Boolean(router.nativeActions.target(secondToken)),
        declaredReleased: released.includes('instance'),
        secondReleased: released.includes('second'),
      },
      {
        currentAtExit: false,
        firstCurrent: false,
        secondCurrent: true,
        tokenActive: false,
        secondTokenActive: true,
        declaredReleased: true,
        secondReleased: false,
      },
      'Worker exit must revoke only the crashed installation while keeping sibling plugins healthy',
    );
    assert.equal(instances[0].runtimeState, 'crashed');
    assert.equal(instances[0].activationState, 'enabled');
    assert.equal(instances[0].lastRuntimeError.code, 'UNEXPECTED_RUNTIME_FAILURE');
    assert.equal(instances[0].lastRuntimeError.occurredAt, 1978);
    assert.equal(instances[1].runtimeState, 'healthy');
    assert.equal(instances[1].lastRuntimeError, undefined);
    assert.ok(!JSON.stringify(instances).includes('stack'));
    assert.deepEqual(await router.invoke('second', 'inspect', {}), secondInfo);
    assert.equal(
      (await router.resolveMemberMcpView()).entries.length,
      2,
      'unavailable slots preserve source ambiguity',
    );
    await assert.rejects(
      router.resolveNativeMcpLaunch({
        mode: 'plugin_native',
        pluginInstanceId: 'instance',
        contributionId: 'ordinary',
      }),
    );
    const refused = await router.attemptInvoke('instance', 'inspect', {});
    assert.equal(refused.status, 'failed');
    assert.equal(refused.effect, 'not_started');
    const repaired = await router.start('instance');
    const repairedInfo = await router.invoke('instance', 'inspect', {});
    assert.equal(repairedInfo.isMainThread, false);
    assert.notEqual(repairedInfo.threadId, firstInfo.threadId);
    assert.notEqual(repairedInfo.threadId, secondInfo.threadId);
    assert.equal(firstEntry?.isCurrent(), false, 'repair must not revive captured activations');
    assert.equal(secondEntry?.isCurrent(), true, 'sibling activation remains current throughout repair');
    const repairedView = await router.resolveMemberMcpView();
    assert.equal(
      repairedView.entries.find((entry) => entry.capabilityId === `plugin:${record.pluginId}:ordinary`)?.isCurrent(),
      true,
    );
    assert.equal(
      repairedView.entries.find((entry) => entry.capabilityId === `plugin:${second.pluginId}:ordinary`)?.isCurrent(),
      true,
    );
    await router.stopAll('test_cleanup');
    await Promise.all([repaired.closed, secondHandle.closed]);
  },
);

function assertIsolated(execution, path) {
  assert.equal(execution.pid, process.pid);
  assert.equal(execution.isMainThread, false, `${path} must execute outside the API thread`);
  assert.ok(execution.threadId > 0, `${path} must run on an execution worker`);
}

test('production module start and action execute outside the API thread', async (t) => {
  const { runtime, record } = await fixture(t);
  await runtime.start('instance', record);
  assertIsolated(await runtime.invoke('instance', 'inspect', {}), 'module action');
});

test('a package with a native addon runs activation, dormant settings, and uninstall in independent processes', async (t) => {
  const { runtime, record, events } = await fixture(t, source, true);

  await runtime.start('instance', record);
  const active = await runtime.invoke('instance', 'inspect', {});
  assert.notEqual(active.pid, process.pid, 'activation must use a separate OS process');
  assert.equal(active.isMainThread, true);
  const stream = await runtime.invoke('instance', 'chunks', {});
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'native-process-bytes');
  const cancel = new AbortController();
  const pending = runtime.invoke('instance', 'waitForAbort', {}, cancel.signal);
  try {
    for (let tick = 0; !events.some(({ message }) => message === 'IPC cancellation witness'); tick++) {
      assert.ok(tick < 200, 'the child must receive the AbortSignal argument');
      await wait(10);
    }
  } finally {
    cancel.abort(new Error('cancelled across fork IPC'));
  }
  assert.equal(await pending, 'cancelled across fork IPC');
  events.length = 0;
  await runtime.stop('instance', 'test-finished');
  assert.throws(() => process.kill(active.pid, 0), { code: 'ESRCH' }, 'stop must reap the child');

  const probe = await runtime.invokeSettings({
    pluginInstanceId: 'instance',
    packageRecord: record,
    method: 'self.test',
    params: {},
    assertCurrent: async () => {},
  });
  assert.equal(probe.handled, true);
  assert.notEqual(probe.result.pid, process.pid);
  assert.throws(() => process.kill(probe.result.pid, 0), { code: 'ESRCH' });

  await runtime.uninstall('instance', record);
  assert.deepEqual(
    events.map(({ message }) => message),
    ['preUninstall', 'uninstall'],
  );
  for (const { fields } of events) assert.notEqual(fields.pid, process.pid);
  assert.equal(events[0].fields.pid, events[1].fields.pid);
  assert.throws(() => process.kill(events[1].fields.pid, 0), { code: 'ESRCH' });
});

test('dormant module settings execute outside the API thread', async (t) => {
  const { runtime, record } = await fixture(t);
  const result = await runtime.invokeSettings({
    pluginInstanceId: 'instance',
    packageRecord: record,
    method: 'self.test',
    params: {},
    assertCurrent: async () => {},
  });
  assert.equal(result.handled, true);
  assertIsolated(result.result, 'settings action');
});

test('module uninstall hooks execute outside the API thread', async (t) => {
  const { runtime, record, events } = await fixture(t);
  await runtime.uninstall('instance', record);
  assert.deepEqual(
    events.map((event) => event.message),
    ['preUninstall', 'uninstall'],
  );
  for (const event of events) assertIsolated(event.fields, event.message);
});

for (const nativeAddon of [false, true]) {
  test('shared MCP uses the selected executor: ' + (nativeAddon ? 'process' : 'thread'), async (t) => {
    const { runtime, record } = await fixture(t, source, nativeAddon);
    await runtime.start('instance', record);
    const factory = await runtime.resolveMcpFactory('instance', 'ordinary');
    assert.equal(typeof factory, 'function');
    const messages = [];
    const server = factory({ invoke: async () => ({}) });
    try {
      await server.connect({
        sessionId: 'fixture-session',
        async start() {},
        async close() {},
        async send(message) {
          messages.push(message);
        },
      });
      assert.equal(messages.length, 1);
      const witness = messages[0].params;
      if (nativeAddon) {
        assert.notEqual(witness.pid, process.pid);
        assert.equal(witness.isMainThread, true);
      } else {
        assertIsolated(witness, 'shared MCP server');
        assert.equal(witness.sessionId, 'fixture-session');
      }
    } finally {
      await server.close();
    }
    if (nativeAddon) assert.throws(() => process.kill(messages[0].params.pid, 0), { code: 'ESRCH' });
  });
}

test('dormant settings still recheck current authority before executing plugin code', async (t) => {
  const { runtime, record, events } = await fixture(t);
  await assert.rejects(
    runtime.invokeSettings({
      pluginInstanceId: 'instance',
      packageRecord: record,
      method: 'self.test',
      params: {},
      assertCurrent: async () => {
        throw new Error('revoked-before-settings');
      },
    }),
    /revoked-before-settings/,
  );
  assert.deepEqual(events, []);
});
