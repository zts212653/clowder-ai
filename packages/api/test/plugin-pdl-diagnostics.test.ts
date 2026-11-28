import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type PluginPdlFragment } from '@cat-cafe/shared';
import { HostInventoryControlPlane, MemoryPluginInventoryStore } from '../src/domains/plugin/host-inventory/index.js';
import { StaticOfficialPluginCatalog } from '../src/domains/plugin/manager/official-catalog-provider.js';
import { PluginManagerService } from '../src/domains/plugin/manager/plugin-manager-service.js';
import { PluginManagerPackageAssetService } from '../src/domains/plugin/manager/plugin-package-assets.js';
import { registerPluginManagerRoutes } from '../src/routes/plugin-manager-routes.js';
import { connectionDiagnosticsFixture as fixture } from './helpers/connection-diagnostics-fixture.js';

const manifest = {
  pluginId: 'dev.clowder.spaces',
  version: '1.0.0',
  contractVersion: '0.1.0',
  name: 'Spaces',
  features: [{ id: 'messaging', name: 'Messaging', resources: [], capabilities: ['messaging.send'] }],
  runtime: { transport: 'builtin' },
};

const pdl: PluginPdlFragment = {
  id: 'test.spaces',
  inserts: [
    {
      id: 'test.space',
      anchor: 'rail.top',
      at: 'inside',
      node: { title: 'Space', icon: 'box', open: { node: 'test.client' } },
    },
  ],
  views: {
    'test.page': { route: 'test-view', vm: 'chatHeader', blocks: [{ type: 'text', text: 'Plugin-owned PDL content' }] },
    'test.client': { type: 'frame', route: 'plug-test', src: 'https://plugin.test/' },
  },
};

async function observedWithin<T>(signal: Promise<T>, stage: string, records: Record<string, unknown>[]): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      signal,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Missing ${stage}: ${JSON.stringify(records.map(({ event, state, source, clientRequestId }) => ({ event, state, source, clientRequestId })))}`,
              ),
            ),
          2_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function installedSnapshot() {
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const digest = `sha512-${createHash('sha512').update('spaces').digest('base64')}`;
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  return { inventory, snapshot: await inventory.snapshot() };
}

test(
  'an aborted /pdl names the inventory snapshot stage when the initial snapshot never returns',
  { timeout: 10_000 },
  async () => {
    // #2102: a cold-start /pdl that hangs inside the stage-1 inventory snapshot must be
    // distinguishable from a package-read hang by its own stages.current.
    const clientRequestId = randomUUID();
    let observePending!: () => void;
    let observeClosed!: () => void;
    const pendingStage = new Promise<void>((resolve) => {
      observePending = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      observeClosed = resolve;
    });
    const { app, records } = await fixture((record) => {
      if (record.event !== 'connection_diagnostic' || record.clientRequestId !== clientRequestId) return;
      if (record.state === 'pending') {
        const stages = record.stages as { current?: { name?: unknown } } | undefined;
        if (stages?.current?.name === 'inventory_snapshot') observePending();
      }
      if (record.state === 'aborted') observeClosed();
    });
    let release!: () => void;
    const gate = new Promise<never>((resolve) => {
      release = () => resolve(undefined as never);
    });
    const manager = new PluginManagerService({
      inventory: { snapshot: async () => gate },
      catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
      consoleFiles: async () => ({ pdl }),
    });
    registerPluginManagerRoutes(app, { manager });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const browserOrigin = 'http://127.0.0.1:3111';
    try {
      const session = await fetch(`${origin}/api/session`, { headers: { origin: browserOrigin } });
      const sessionCookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
      let client!: ReturnType<typeof httpRequest>;
      const request = new Promise<unknown>((resolve) => {
        client = httpRequest(
          `${origin}/api/plugin-manager/pdl`,
          {
            method: 'GET',
            headers: {
              cookie: sessionCookie,
              origin: browserOrigin,
              'x-clowder-client-request': clientRequestId,
            },
          },
          (response) => {
            response.resume();
            resolve('unexpected response');
          },
        );
        client.on('error', resolve);
        client.end();
      });
      await observedWithin(pendingStage, 'pending diagnostic inside inventory_snapshot', records);
      client.destroy();
      const outcome = await observedWithin(request, 'client socket closure', records);
      assert.ok(outcome instanceof Error);
      await observedWithin(disconnected, 'disconnect diagnostic', records);
      const aborted = records.filter(
        (record) =>
          record.event === 'connection_diagnostic' &&
          record.clientRequestId === clientRequestId &&
          record.state === 'aborted',
      );
      assert.equal(aborted.length, 1);
      const stages = aborted[0]!.stages as
        | { current?: { name?: unknown; elapsedMs?: unknown }; completed?: { name?: unknown }[] }
        | undefined;
      assert.equal(stages?.current?.name, 'inventory_snapshot');
      assert.equal(typeof stages?.current?.elapsedMs, 'number');
      assert.deepEqual(stages?.completed ?? [], []);
    } finally {
      release();
      await app.close();
    }
  },
);

test(
  'an aborted /pdl names package_read when a verified package locate/read never returns',
  { timeout: 10_000 },
  async () => {
    // #2102: two concurrent /pdl requests share one in-flight package read; each
    // request must still name package_read while it waits on the shared result.
    const firstRequestId = randomUUID();
    const secondRequestId = randomUUID();
    const pendings = new Map<string, () => void>();
    const pendingStage = (id: string) =>
      new Promise<void>((resolve) => {
        pendings.set(id, resolve);
      });
    const firstPending = pendingStage(firstRequestId);
    const secondPending = pendingStage(secondRequestId);
    let observeClosed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      observeClosed = resolve;
    });
    let abortedCount = 0;
    const { app, records } = await fixture((record) => {
      if (record.event !== 'connection_diagnostic') return;
      const id = record.clientRequestId as string | undefined;
      if (id !== firstRequestId && id !== secondRequestId) return;
      if (record.state === 'pending') {
        const stages = record.stages as { current?: { name?: unknown } } | undefined;
        if (stages?.current?.name === 'package_read') pendings.get(id)?.();
      }
      if (record.state === 'aborted' && ++abortedCount === 2) observeClosed();
    });
    const { inventory, snapshot } = await installedSnapshot();
    let release!: () => void;
    const packageGate = new Promise<never>((resolve) => {
      release = () => resolve(undefined as never);
    });
    let loadCount = 0;
    const assets = new PluginManagerPackageAssetService({
      inventory: { snapshot: async () => snapshot },
      packages: {
        resolveInstalledPackage: async () => {
          loadCount += 1;
          await packageGate;
          throw new Error('unreachable: test released a package read that must stay suspended');
        },
      },
      packagesRoot: join(tmpdir(), 'pdl-diagnostics-packages'),
      catalog: new StaticOfficialPluginCatalog([]),
    });
    const manager = new PluginManagerService({
      inventory: { snapshot: async () => snapshot },
      catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
      consoleFiles: (pluginId, stage) => assets.readConsole(pluginId, stage),
    });
    registerPluginManagerRoutes(app, { manager });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const browserOrigin = 'http://127.0.0.1:3111';
    try {
      const session = await fetch(`${origin}/api/session`, { headers: { origin: browserOrigin } });
      const sessionCookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
      const startRequest = (id: string) => {
        let client!: ReturnType<typeof httpRequest>;
        const request = new Promise<unknown>((resolve) => {
          client = httpRequest(
            `${origin}/api/plugin-manager/pdl`,
            {
              method: 'GET',
              headers: {
                cookie: sessionCookie,
                origin: browserOrigin,
                'x-clowder-client-request': id,
              },
            },
            (response) => {
              response.resume();
              resolve('unexpected response');
            },
          );
          client.on('error', resolve);
          client.end();
        });
        return { client, request };
      };
      const first = startRequest(firstRequestId);
      await observedWithin(firstPending, 'pending diagnostic inside package_read (first request)', records);
      // The second request reuses the same in-flight package read instead of
      // starting its own; its own tracker must still reach package_read.
      const second = startRequest(secondRequestId);
      await observedWithin(secondPending, 'pending diagnostic inside package_read (shared request)', records);
      assert.equal(loadCount, 1, 'one shared package read serves both requests');
      first.client.destroy();
      second.client.destroy();
      const firstOutcome = await observedWithin(first.request, 'first client socket closure', records);
      const secondOutcome = await observedWithin(second.request, 'shared client socket closure', records);
      assert.ok(firstOutcome instanceof Error);
      assert.ok(secondOutcome instanceof Error);
      await observedWithin(disconnected, 'disconnect diagnostics', records);
      for (const id of [firstRequestId, secondRequestId]) {
        const aborted = records.filter(
          (record) =>
            record.event === 'connection_diagnostic' && record.clientRequestId === id && record.state === 'aborted',
        );
        assert.equal(aborted.length, 1, `one aborted record for ${id}`);
        const stages = aborted[0]!.stages as
          | { current?: { name?: unknown; elapsedMs?: unknown }; completed?: { name?: unknown }[] }
          | undefined;
        // The innermost in-flight span names the package-read wait for both the
        // request that runs the loader and the request sharing its promise.
        assert.equal(stages?.current?.name, 'package_read', JSON.stringify(stages));
        const completed = (stages?.completed ?? []).map((entry) => entry.name);
        assert.ok(completed.includes('inventory_snapshot'), JSON.stringify(stages));
        assert.ok(completed.includes('console_inventory'), JSON.stringify(stages));
        assert.ok(!completed.includes('package_read'), JSON.stringify(stages));
        assert.ok(!completed.includes('pdl_assemble'), JSON.stringify(stages));
      }
      assert.equal((await inventory.snapshot()).packages.length, 1);
    } finally {
      release();
      await app.close();
    }
  },
);

test('a fast /pdl keeps its response and emits no request diagnostics', { timeout: 10_000 }, async () => {
  const { app, records } = await fixture();
  const { snapshot } = await installedSnapshot();
  const manager = new PluginManagerService({
    inventory: { snapshot: async () => snapshot },
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles: async (pluginId) => (pluginId === manifest.pluginId ? { pdl } : {}),
  });
  registerPluginManagerRoutes(app, { manager });
  try {
    const deniedRequestId = randomUUID();
    const denied = await app.inject({
      url: '/api/plugin-manager/pdl',
      headers: { 'x-clowder-client-request': deniedRequestId },
    });
    assert.equal(denied.statusCode, 401);
    const deniedDiagnostic = records.find(
      (record) =>
        record.event === 'connection_diagnostic' &&
        record.clientRequestId === deniedRequestId &&
        record.state === 'finish',
    );
    assert.ok(deniedDiagnostic, 'the rejected request still leaves its finish record');
    assert.equal(deniedDiagnostic.stages, undefined, 'no tracker exists before the route admits the request');

    const session = await app.inject('/api/session');
    const sessionCookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
    const clientRequestId = randomUUID();
    const response = await app.inject({
      url: '/api/plugin-manager/pdl',
      headers: {
        cookie: sessionCookie,
        'x-clowder-client-request': clientRequestId,
      },
    });
    assert.equal(response.statusCode, 200);
    const fragment = response.json().fragments[manifest.pluginId];
    assert.equal(fragment.id, 'test.spaces');
    assert.match(fragment.subtree, /^[0-9a-f]{64}$/);
    const diagnostics = records.filter(
      (record) => record.event === 'connection_diagnostic' && record.clientRequestId === clientRequestId,
    );
    assert.deepEqual(diagnostics, [], 'the fast path gains no extra logging');
  } finally {
    await app.close();
  }
});
