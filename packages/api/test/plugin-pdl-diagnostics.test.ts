import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { type PluginPdlFragment } from '@cat-cafe/shared';
import type { FastifyRequest } from 'fastify';
import { FilesystemVerifiedPluginPackageLocator } from '../src/domains/plugin/external-runtime/filesystem-package-locator.js';
import { packageStagingPhase } from '../src/domains/plugin/external-runtime/package-staging-diagnostics.js';
import { HostInventoryControlPlane, MemoryPluginInventoryStore } from '../src/domains/plugin/host-inventory/index.js';
import { StaticOfficialPluginCatalog } from '../src/domains/plugin/manager/official-catalog-provider.js';
import { PluginManagerService } from '../src/domains/plugin/manager/plugin-manager-service.js';
import { PluginManagerPackageAssetService } from '../src/domains/plugin/manager/plugin-package-assets.js';
import { registerPluginManagerRoutes } from '../src/routes/plugin-manager-routes.js';
import { type RequestStageSnapshot, requestStageProgress } from '../src/utils/request-stage-progress.js';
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

type PackageLoad = NonNullable<NonNullable<RequestStageSnapshot['current']>['packageLoad']>;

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
  'a /pdl retry shares the package load that outlives the first disconnected request',
  { timeout: 10_000 },
  async (context) => {
    // #2102: the original loader outlives the first socket and serves the retry.
    const firstRequestId = randomUUID();
    const secondRequestId = randomUUID();
    const observations = new Map<string, (record: Record<string, unknown>) => void>();
    const observe = (key: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        observations.set(key, resolve);
      });
    const firstPending = observe(firstRequestId);
    const secondPending = observe(secondRequestId);
    const firstDisconnected = observe(`aborted:${firstRequestId}`);
    const secondDisconnected = observe(`aborted:${secondRequestId}`);
    const verifying = observe('verify');
    const reading = observe('read');
    const releasing = observe('release');
    const { app, records } = await fixture((record) => {
      if (record.event !== 'connection_diagnostic') return;
      const id = record.clientRequestId as string | undefined;
      if (id !== firstRequestId && id !== secondRequestId) return;
      if (record.state === 'aborted') {
        observations.get(`aborted:${id}`)?.(record);
        return;
      }
      if (record.state !== 'pending') return;
      const current = (record.stages as RequestStageSnapshot | undefined)?.current;
      if (current?.name !== 'package_read') return;
      observations.get(id)?.(record);
      const substage = current.packageLoad?.current.name;
      if (id === secondRequestId && substage) observations.get(substage)?.(record);
    });
    const { snapshot } = await installedSnapshot();
    const installedManifest = snapshot.packages[0]?.manifest;
    assert.ok(installedManifest);
    const locateGate = Promise.withResolvers<void>();
    const verifyGate = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    // The missing synthetic console still exercises the actual directory read and both checks.
    const rootDir = join(tmpdir(), `pdl-read-${randomUUID()}`);
    const consoleDir = join(rootDir, 'console');
    const readdir = fs.readdir;
    const readdirMock = context.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
      if (args[0] === consoleDir) await readGate.promise;
      return readdir(...args);
    });
    syncBuiltinESMExports();
    let loadCount = 0;
    const assets = new PluginManagerPackageAssetService({
      inventory: { snapshot: async () => snapshot },
      packages: {
        resolveInstalledPackage: async () => {
          loadCount += 1;
          await locateGate.promise;
          return {
            rootDir,
            manifest: installedManifest,
            verifyIntegrity: () => verifyGate.promise,
            release: () => releaseGate.promise,
          };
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
      first.client.destroy();
      assert.ok((await observedWithin(first.request, 'first client socket closure', records)) instanceof Error);
      const firstAborted = await observedWithin(firstDisconnected, 'first disconnect diagnostic', records);

      const second = startRequest(secondRequestId);
      const secondLocating = await observedWithin(secondPending, 'shared locate diagnostic', records);
      assert.equal(loadCount, 1, 'one shared package read serves both requests');
      const firstLoad = (firstAborted.stages as RequestStageSnapshot).current?.packageLoad;
      const sharedLoad = (secondLocating.stages as RequestStageSnapshot).current?.packageLoad;
      assert.ok(firstLoad && sharedLoad, 'both requests report a package load identity');
      assert.ok(Number.isSafeInteger(firstLoad.id) && firstLoad.id > 0);
      assert.equal(sharedLoad.id, firstLoad.id);
      locateGate.resolve();
      const secondVerifying = await observedWithin(verifying, 'shared verify diagnostic', records);
      verifyGate.resolve();
      const secondReading = await observedWithin(reading, 'shared console read diagnostic', records);
      readGate.resolve();
      await observedWithin(releasing, 'shared release diagnostic', records);
      second.client.destroy();
      assert.ok((await observedWithin(second.request, 'shared client socket closure', records)) instanceof Error);
      const secondAborted = await observedWithin(secondDisconnected, 'shared disconnect diagnostic', records);
      assert.notEqual(firstAborted.reqId, secondAborted.reqId);
      const loads = [firstAborted, secondLocating, secondVerifying, secondReading, secondAborted].map((record) => {
        const stages = record.stages as RequestStageSnapshot | undefined;
        assert.equal(stages?.current?.name, 'package_read', JSON.stringify(stages));
        const completed = (stages?.completed ?? []).map((entry) => entry.name);
        assert.ok(completed.includes('inventory_snapshot'), JSON.stringify(stages));
        assert.ok(completed.includes('console_inventory'), JSON.stringify(stages));
        assert.ok(!completed.includes('package_read'), JSON.stringify(stages));
        assert.ok(!completed.includes('pdl_assemble'), JSON.stringify(stages));
        return stages?.current?.packageLoad;
      });
      assert.deepEqual(
        loads.map((load) => load && [load.id, load.state, load.current?.name]),
        [
          [firstLoad.id, 'new', 'locate'],
          [firstLoad.id, 'shared', 'locate'],
          [firstLoad.id, 'shared', 'verify'],
          [firstLoad.id, 'shared', 'read'],
          [firstLoad.id, 'shared', 'release'],
        ],
      );
      for (const load of loads) {
        assert.ok(load?.current && load.current.elapsedMs >= 0);
        assert.deepEqual(Object.keys(load).sort(), ['current', 'id', 'packageDigest', 'pluginId', 'state']);
        assert.equal(load.pluginId, manifest.pluginId);
        assert.match(load.packageDigest, /^sha512-/);
        assert.deepEqual(Object.keys(load.current).sort(), ['elapsedMs', 'name']);
      }
      releaseGate.resolve();
      const recovered = await app.inject({
        url: '/api/plugin-manager/pdl',
        headers: { cookie: sessionCookie, 'x-clowder-client-request': randomUUID() },
      });
      assert.equal(recovered.statusCode, 200);
      assert.deepEqual(recovered.json(), { fragments: {} });
      assert.equal(loadCount, 1, 'the completed result is still cached');
    } finally {
      locateGate.resolve();
      verifyGate.resolve();
      readGate.resolve();
      releaseGate.resolve();
      await app.close();
      readdirMock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  'a failed /pdl package load is evicted and the retry gets a fresh load identity',
  { timeout: 10_000 },
  async () => {
    const failedId = randomUUID();
    const retryId = randomUUID();
    const failedPending = Promise.withResolvers<number>();
    const retryPending = Promise.withResolvers<number>();
    const { app, records } = await fixture((record) => {
      if (record.event !== 'connection_diagnostic' || record.state !== 'pending') return;
      const load = (record.stages as RequestStageSnapshot | undefined)?.current?.packageLoad;
      if (load?.state !== 'new' || load.current.name !== 'locate') return;
      if (record.clientRequestId === failedId) failedPending.resolve(load.id);
      if (record.clientRequestId === retryId) retryPending.resolve(load.id);
    });
    const { snapshot } = await installedSnapshot();
    const installedManifest = snapshot.packages[0]?.manifest;
    assert.ok(installedManifest);
    const failGate = Promise.withResolvers<void>();
    const retryGate = Promise.withResolvers<void>();
    let loadCount = 0;
    const assets = new PluginManagerPackageAssetService({
      inventory: { snapshot: async () => snapshot },
      packages: {
        resolveInstalledPackage: async () => {
          if (++loadCount === 1) {
            await failGate.promise;
            throw new Error('synthetic package load failure');
          }
          await retryGate.promise;
          return {
            rootDir: join(tmpdir(), `pdl-retry-${randomUUID()}`),
            manifest: installedManifest,
            verifyIntegrity: async () => {},
            release: async () => {},
          };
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
    try {
      const session = await app.inject('/api/session');
      const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
      const read = (id: string) =>
        app
          .inject({ url: '/api/plugin-manager/pdl', headers: { cookie, 'x-clowder-client-request': id } })
          .then((response) => response);
      const failed = read(failedId);
      const originalLoadId = await observedWithin(failedPending.promise, 'first load before rejection', records);
      failGate.resolve();
      assert.equal((await failed).statusCode, 500);

      const retry = read(retryId);
      const retriedLoadId = await observedWithin(
        Promise.race([
          retryPending.promise,
          retry.then(({ statusCode }) => assert.fail(`retry finished with ${statusCode} before starting a new load`)),
        ]),
        'retry package load',
        records,
      );
      assert.notEqual(retriedLoadId, originalLoadId);
      assert.equal(loadCount, 2);
      retryGate.resolve();
      assert.equal((await retry).statusCode, 200);
    } finally {
      failGate.resolve();
      retryGate.resolve();
      await app.close();
    }
  },
);

test(
  'a shared /pdl locate reports copy and manifest waits for a real small archive',
  { timeout: 15_000 },
  async (context) => {
    const root = await fs.mkdtemp(join(tmpdir(), 'pdl-locate-'));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = join(root, 'package');
    await fs.mkdir(join(source, 'console'), { recursive: true });
    await fs.writeFile(join(source, 'manifest.json'), JSON.stringify(manifest));
    await fs.writeFile(join(source, 'console', 'pdl.yaml'), JSON.stringify(pdl));
    await promisify(execFile)('tar', ['-czf', 'fixture.tgz', 'package'], { cwd: root, windowsHide: true });
    const bytes = await fs.readFile(join(root, 'fixture.tgz'));
    const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const inventory = new MemoryPluginInventoryStore();
    await new HostInventoryControlPlane(inventory).installPackage({
      manifest,
      packagePluginId: manifest.pluginId,
      computedPackageDigest: digest,
      expectedPackageDigest: digest,
    });
    const cache = join(root, 'cache');
    const locator = new FilesystemVerifiedPluginPackageLocator(cache);
    const artifact = locator.packageRoot(digest);
    const archive = join(artifact, 'package.tgz');
    await fs.mkdir(artifact, { recursive: true });
    await fs.writeFile(archive, bytes);
    const copy = Promise.withResolvers<void>();
    const walkConsole = Promise.withResolvers<void>();
    const reachedTree = Promise.withResolvers<void>();
    const manifestRead = Promise.withResolvers<void>();
    const reachedManifest = Promise.withResolvers<void>();
    const open = fs.open;
    const readdir = fs.readdir;
    const readFile = fs.readFile;
    const openMock = context.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      if (args[0] === archive) await copy.promise;
      return open(...args);
    });
    const treeMock = context.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
      const directory = args[0];
      if (
        typeof directory === 'string' &&
        basename(directory) === 'console' &&
        basename(dirname(directory)) === 'partial'
      ) {
        reachedTree.resolve();
        await walkConsole.promise;
      }
      return readdir(...args);
    });
    const readMock = context.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
      const file = args[0];
      if (
        typeof file === 'string' &&
        file.startsWith(cache) &&
        basename(dirname(file)) === 'ready' &&
        basename(file) === 'manifest.json'
      ) {
        reachedManifest.resolve();
        await manifestRead.promise;
      }
      return readFile(...args);
    });
    syncBuiltinESMExports();
    const firstId = randomUUID();
    const retryId = randomUUID();
    const firstPending = Promise.withResolvers<PackageLoad>();
    let firstRequest: FastifyRequest | undefined;
    const retryPending = Promise.withResolvers<PackageLoad>();
    const { app, records } = await fixture((record) => {
      if (record.event !== 'connection_diagnostic' || record.state !== 'pending') return;
      const load = (record.stages as RequestStageSnapshot | undefined)?.current?.packageLoad;
      if (load?.current.name !== 'locate' || load.current.elapsedMs < 5) return;
      if (record.clientRequestId === firstId && load.locate?.current.name === 'copy') firstPending.resolve(load);
      if (record.clientRequestId === retryId) retryPending.resolve(load);
    });
    app.addHook('onRequest', async (request) => {
      if (request.headers['x-clowder-client-request'] === firstId) firstRequest = request;
    });
    const assets = new PluginManagerPackageAssetService({
      inventory,
      packages: { resolveInstalledPackage: locator.resolveInstalledPackage.bind(locator) },
      packagesRoot: cache,
      catalog: new StaticOfficialPluginCatalog([]),
    });
    registerPluginManagerRoutes(app, {
      manager: new PluginManagerService({
        inventory,
        catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
        consoleFiles: (pluginId, stage) => assets.readConsole(pluginId, stage),
      }),
    });
    const requests: PromiseLike<unknown>[] = [];
    try {
      const session = await app.inject('/api/session');
      const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
      const read = (id: string) => {
        const request = app
          .inject({ url: '/api/plugin-manager/pdl', headers: { cookie, 'x-clowder-client-request': id } })
          .then((reply) => reply);
        requests.push(request);
        return request;
      };
      const first = read(firstId);
      const copying = await observedWithin(firstPending.promise, 'small archive copy', records);
      assert.equal(copying.locate?.current.name, 'copy', 'the real archive wait carries the copy phase');
      assert.deepEqual(copying.locate.completed, []);
      assert.ok(copying.locate.current.elapsedMs > 0);
      assert.equal(copying.state, 'new');
      copy.resolve();
      await observedWithin(reachedTree.promise, 'console directory walk', records);
      assert.ok(firstRequest);
      const hashing = requestStageProgress(firstRequest)?.current?.packageLoad;
      assert.equal(hashing?.locate?.current.name, 'tree');
      assert.equal(hashing.id, copying.id);
      assert.deepEqual(hashing.tree, {
        directoriesVisited: 1,
        filesHashed: 1,
        bytesHashed: Buffer.byteLength(JSON.stringify(manifest)),
      });
      walkConsole.resolve();

      await observedWithin(reachedManifest.promise, 'real archive manifest read', records);
      const retry = read(retryId);
      const readingManifest = await observedWithin(retryPending.promise, 'shared manifest diagnostic', records);
      assert.equal(readingManifest.id, copying.id);
      assert.equal(readingManifest.state, 'shared');
      assert.equal(readingManifest.pluginId, manifest.pluginId);
      assert.equal(readingManifest.packageDigest, digest);
      assert.deepEqual(readingManifest.tree, {
        directoriesVisited: 2,
        filesHashed: 2,
        bytesHashed: Buffer.byteLength(JSON.stringify(manifest)) + Buffer.byteLength(JSON.stringify(pdl)),
      });
      const locate = readingManifest.locate;
      assert.ok(locate);
      assert.equal(locate.current.name, 'manifest');
      assert.ok(locate.current.elapsedMs > 0);
      assert.deepEqual(Object.keys(locate).sort(), ['completed', 'current']);
      assert.deepEqual(Object.keys(locate.current).sort(), ['elapsedMs', 'name']);
      assert.deepEqual(
        locate.completed.map(({ name }) => name),
        ['copy', 'digest', 'preflight', 'list', 'extract', 'tree', 'seal'],
      );
      for (const phase of locate.completed) {
        assert.deepEqual(Object.keys(phase).sort(), ['ms', 'name']);
        assert.ok(Number.isFinite(phase.ms) && phase.ms >= 0);
      }
      context.diagnostic(JSON.stringify({ loadId: copying.id, copy: copying.locate.current, shared: locate }));
      manifestRead.resolve();
      const responses = await Promise.all([first, retry]);
      assert.deepEqual(
        responses.map(({ statusCode }) => statusCode),
        [200, 200],
      );
      assert.equal(responses[0].body, responses[1].body);
      assert.equal(responses[1].json().fragments[manifest.pluginId].id, pdl.id);
    } finally {
      copy.resolve();
      walkConsole.resolve();
      manifestRead.resolve();
      await Promise.allSettled(requests);
      await app.close();
      openMock.mock.restore();
      treeMock.mock.restore();
      readMock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test(
  'archive failure reports cleanup while retaining the failed preflight phase',
  { timeout: 10_000 },
  async (context) => {
    const root = await fs.mkdtemp(join(tmpdir(), 'pdl-locate-failure-'));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const bytes = Buffer.from('synthetic invalid gzip');
    const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const inventory = new MemoryPluginInventoryStore();
    await new HostInventoryControlPlane(inventory).installPackage({
      manifest,
      packagePluginId: manifest.pluginId,
      computedPackageDigest: digest,
      expectedPackageDigest: digest,
    });
    const locator = new FilesystemVerifiedPluginPackageLocator(root);
    const artifact = locator.packageRoot(digest);
    await fs.mkdir(artifact, { recursive: true });
    await fs.writeFile(join(artifact, 'package.tgz'), bytes);
    const cleanup = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<unknown>();
    const cleaning = Promise.withResolvers<PackageLoad>();
    const rm = fs.rm;
    const rmMock = context.mock.method(fs, 'rm', async (...args: Parameters<typeof rm>) => {
      const path = args[0];
      if (typeof path === 'string' && dirname(path) === root && basename(path).startsWith('.runtime-stage-')) {
        await cleanup.promise;
      }
      return rm(...args);
    });
    syncBuiltinESMExports();
    const id = randomUUID();
    const { app, records } = await fixture((record) => {
      if (record.event !== 'connection_diagnostic' || record.clientRequestId !== id || record.state !== 'pending')
        return;
      const load = (record.stages as RequestStageSnapshot | undefined)?.current?.packageLoad;
      if (load?.locate?.current.name === 'cleanup') cleaning.resolve(load);
    }, 80);
    const assets = new PluginManagerPackageAssetService({
      inventory,
      packages: {
        resolveInstalledPackage: (key, onLocatePhase) =>
          locator.resolveInstalledPackage(key, onLocatePhase).catch((error: unknown) => {
            failure.resolve(error);
            throw error;
          }),
      },
      packagesRoot: root,
      catalog: new StaticOfficialPluginCatalog([]),
    });
    registerPluginManagerRoutes(app, {
      manager: new PluginManagerService({
        inventory,
        catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
        consoleFiles: (pluginId, stage) => assets.readConsole(pluginId, stage),
      }),
    });
    const session = await app.inject('/api/session');
    const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
    const response = app
      .inject({ url: '/api/plugin-manager/pdl', headers: { cookie, 'x-clowder-client-request': id } })
      .then((reply) => reply);
    try {
      const load = await observedWithin(cleaning.promise, 'cleanup after invalid archive preflight', records);
      assert.equal(load.current.name, 'locate');
      assert.equal(load.locate?.current.name, 'cleanup');
      assert.deepEqual(
        load.locate.completed.map(({ name }) => name),
        ['copy', 'digest', 'preflight'],
      );
      cleanup.resolve();
      const failed = await response;
      assert.equal(failed.statusCode, 500);
      assert.deepEqual(failed.json(), { error: 'Plugin manager operation failed', code: 'PLUGIN_MANAGER_FAILED' });
      const error = await observedWithin(failure.promise, 'original staging error', records);
      assert.equal(packageStagingPhase(error), 'preflight');
      context.diagnostic(
        JSON.stringify({ loadId: load.id, locate: load.locate, errorPhase: packageStagingPhase(error) }),
      );
    } finally {
      cleanup.resolve();
      await response;
      await app.close();
      rmMock.mock.restore();
      syncBuiltinESMExports();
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
