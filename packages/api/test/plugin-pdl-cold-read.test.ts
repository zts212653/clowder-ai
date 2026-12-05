import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HostInventoryControlPlane, MemoryPluginInventoryStore } from '../src/domains/plugin/host-inventory/index.js';
import { StaticOfficialPluginCatalog } from '../src/domains/plugin/manager/official-catalog-provider.js';
import {
  PluginManagerService,
  PluginManagerServiceError,
} from '../src/domains/plugin/manager/plugin-manager-service.js';
import { PluginManagerPackageAssetService } from '../src/domains/plugin/manager/plugin-package-assets.js';
import { registerPluginManagerRoutes } from '../src/routes/plugin-manager-routes.js';
import type { RequestStageSnapshot } from '../src/utils/request-stage-progress.js';
import { connectionDiagnosticsFixture } from './helpers/connection-diagnostics-fixture.js';

const path = '/api/plugin-manager/pdl';

async function coldReader(
  context: TestContext,
  work: Partial<Record<'locate' | 'verify' | 'release', (slot: number) => Promise<void>>>,
  pdlSlots = new Set([0, 1, 2, 3, 4, 5]),
) {
  // The same 22 installed packages and 6 console/pdl.yaml files as the #2102 replay.
  const root = await mkdtemp(join(tmpdir(), 'pdl-cold-read-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const packageRoots = new Map<string, string>();
  const withPdl = new Set<string>();
  for (let index = 0; index < 22; index++) {
    const pluginId = `dev.clowder.pdl-fixture-${index}`;
    const manifest = {
      pluginId,
      name: `PDL fixture ${index}`,
      version: '1.0.0',
      contractVersion: '0.1.0',
      features: [{ id: 'messaging', name: 'Messaging', resources: [], capabilities: ['messaging.send'] }],
      runtime: { transport: 'builtin' },
    };
    const digest = `sha512-${createHash('sha512').update(pluginId).digest('base64')}`;
    await control.installPackage({
      manifest,
      packagePluginId: pluginId,
      computedPackageDigest: digest,
      expectedPackageDigest: digest,
    });
    const packageRoot = join(root, `plugin-${index}`);
    const consoleRoot = join(packageRoot, 'console');
    await mkdir(consoleRoot, { recursive: true });
    if (pdlSlots.has(index)) {
      withPdl.add(pluginId);
      await writeFile(
        join(consoleRoot, 'pdl.yaml'),
        JSON.stringify({
          id: `fixture.pdl-${index}`,
          views: { 'fixture.view': { route: 'fixture-view', vm: 'chatHeader' } },
        }),
      );
    }
    packageRoots.set(digest, packageRoot);
  }
  const snapshot = await inventory.snapshot();
  const released = snapshot.instances.map(() => Promise.withResolvers<void>());
  const starts: number[] = [];
  const finishes: { slot: number; elapsedMs: number; locateMs: number }[] = [];
  const counts = { active: 0, peak: 0 };
  const assets = new PluginManagerPackageAssetService({
    inventory,
    catalog: new StaticOfficialPluginCatalog([]),
    packagesRoot: root,
    packages: {
      async resolveInstalledPackage(digest) {
        const slot = snapshot.instances.findIndex((instance) => instance.packageDigest === digest);
        const manifest = snapshot.packages.find((pkg) => pkg.packageDigest === digest)?.manifest;
        const rootDir = packageRoots.get(digest);
        assert.ok(manifest && rootDir && slot >= 0);
        const started = performance.now();
        starts.push(slot);
        counts.peak = Math.max(counts.peak, ++counts.active);
        await work.locate?.(slot);
        const locateMs = performance.now() - started;
        return {
          manifest,
          rootDir,
          async verifyIntegrity() {
            await work.verify?.(slot);
          },
          async release() {
            await work.release?.(slot);
            counts.active--;
            finishes.push({ slot, elapsedMs: performance.now() - started, locateMs });
            released[slot]?.resolve();
          },
        };
      },
    },
  });
  const manager = new PluginManagerService({
    inventory,
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles: (pluginId, stage) => assets.readConsole(pluginId, stage),
  });
  const { app, records } = await connectionDiagnosticsFixture();
  context.after(() => app.close());
  registerPluginManagerRoutes(app, { manager });
  const session = await app.inject('/api/session');
  const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
  const requestId = randomUUID();
  const read = () =>
    app.inject({ url: path, headers: { cookie, 'x-clowder-client-request': requestId } }).then((reply) => reply);
  const expected = snapshot.instances.filter(({ pluginId }) => withPdl.has(pluginId)).map(({ pluginId }) => pluginId);
  const pluginIds = snapshot.instances.map(({ pluginId }) => pluginId);
  const readIndex = (slot: number) => app.inject({ url: `${path}/${pluginIds[slot]}/index`, headers: { cookie } });
  const clickEntry = (slot: number) => app.inject({ url: `${path}/${pluginIds[slot]}`, headers: { cookie } });
  return { app, read, readIndex, clickEntry, records, requestId, expected, starts, finishes, released, counts };
}

test('cold PDL overlaps two of 22 package loads and keeps the six fragments in inventory order', async (context) => {
  const fixture = await coldReader(context, {
    locate: (slot) => delay(slot === 0 ? 105 : 18),
    verify: () => delay(5),
    release: () => delay(3),
  });
  assert.equal((await fixture.app.inject(path)).statusCode, 401);
  assert.deepEqual(fixture.starts, []);
  const started = performance.now();
  const reply = await fixture.read();
  const wallMs = Math.round(performance.now() - started);
  assert.equal(reply.statusCode, 200);
  const fragments = reply.json().fragments;
  assert.deepEqual(Object.keys(fragments), fixture.expected);
  assert.equal(fixture.expected.length, 6);
  const single = fixture.finishes.find(({ slot }) => slot === 0);
  assert.ok(single && single.locateMs >= 100);
  assert.equal(fixture.starts.length, 22);
  assert.equal(fixture.finishes.length, 22);
  assert.equal(fixture.counts.active, 0);
  const sumPackageMs = Math.round(fixture.finishes.reduce((total, row) => total + row.elapsedMs, 0));
  const hash = createHash('sha256').update(reply.body).digest('hex');
  assert.equal(
    hash,
    '59df762a9a1cb953be84b13a988b7e1519a4b68f2d52513dca71c3e3fc5e8ef2',
    'matches the serial fixture response',
  );
  context.diagnostic(
    JSON.stringify({
      wallMs,
      sumPackageMs,
      peak: fixture.counts.peak,
      firstLocateMs: Math.round(single.locateMs),
      packages: fixture.starts.length,
      fragments: fixture.expected.length,
      sha256: hash,
    }),
  );
  assert.equal(fixture.counts.peak, 2, 'the cold index overlaps one pair of package loads');
  assert.equal(fixture.finishes[0]?.slot, 1);
  const pending = fixture.records
    .filter((record) => record.clientRequestId === fixture.requestId && record.state === 'pending')
    .map((record) => (record.stages as RequestStageSnapshot)?.current?.packageLoad);
  assert.ok(pending.some((load) => load?.current.name === 'locate' && load.current.elapsedMs >= 60));
});

test('legacy aggregate PDL preserves the first error and leaves later packages unstarted', async (context) => {
  const peerEntered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const peer = Promise.withResolvers<void>();
  const fixture = await coldReader(context, {
    async verify(slot) {
      if (slot === 2) {
        await fail.promise;
        throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', 'synthetic earlier package failure');
      }
      if (slot === 3) {
        peerEntered.resolve();
        await peer.promise;
      }
    },
  });
  const reply = fixture.read();
  try {
    await Promise.race([peerEntered.promise, delay(1_000).then(() => assert.fail('peer did not enter verification'))]);
    fail.resolve();
    const failed = await Promise.race([
      reply,
      delay(1_000).then(() => assert.fail('error waited for the later package')),
    ]);
    assert.equal(failed.statusCode, 404);
    assert.deepEqual(failed.json(), { code: 'PLUGIN_NOT_FOUND', error: 'synthetic earlier package failure' });
    assert.deepEqual(fixture.starts, [0, 1, 2, 3]);
  } finally {
    fail.resolve();
    peer.resolve();
    await reply;
    if (fixture.starts.includes(3)) await fixture.released[3]?.promise;
  }
  assert.equal(fixture.counts.active, 0);
});

test('legacy aggregate PDL preserves inventory error order when its peer fails first', async (context) => {
  const earlier = Promise.withResolvers<void>();
  const fixture = await coldReader(context, {
    async verify(slot) {
      if (slot === 2) {
        await earlier.promise;
        throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', 'synthetic earlier package failure');
      }
      if (slot === 3) throw new Error('synthetic later package failure');
    },
  });
  const laterReleased = fixture.released[3];
  assert.ok(laterReleased);
  const reply = fixture.read();
  try {
    await Promise.race([laterReleased.promise, delay(1_000).then(() => assert.fail('later package did not reject'))]);
    await delay(15);
    earlier.resolve();
    const failed = await reply;
    assert.equal(failed.statusCode, 404);
    assert.deepEqual(failed.json(), { code: 'PLUGIN_NOT_FOUND', error: 'synthetic earlier package failure' });
    assert.deepEqual(fixture.starts, [0, 1, 2, 3]);
  } finally {
    earlier.resolve();
    await reply;
  }
  assert.equal(fixture.counts.active, 0);
});

test('isolated PDL exposes a later healthy index and subtree while reads 4 and 14 are held', async (context) => {
  const fourth = Promise.withResolvers<void>();
  const fourteenth = Promise.withResolvers<void>();
  const fixture = await coldReader(
    context,
    {
      verify(slot) {
        return slot === 3 ? fourth.promise : slot === 13 ? fourteenth.promise : Promise.resolve();
      },
    },
    new Set([0, 1, 3, 13, 18, 21]),
  );
  assert.equal((await fixture.app.inject(`${path}/dev.clowder.pdl-fixture-0/index`)).statusCode, 401);
  assert.deepEqual(fixture.starts, []);
  const reads = Array.from({ length: 22 }, (_, slot) => fixture.readIndex(slot).then((response) => response));
  try {
    const healthy = await Promise.race([
      reads[21],
      delay(2_000, null, { ref: false }).then(() => assert.fail('the last healthy plugin waited on the held packages')),
    ]);
    assert.ok(healthy);
    assert.equal(healthy.statusCode, 200);
    assert.ok(healthy.json().fragment.subtree);
    assert.ok(fixture.starts.includes(3) && fixture.starts.includes(13));
    assert.equal(
      fixture.finishes.some(({ slot }) => slot === 3 || slot === 13),
      false,
    );
    const subtree = await fixture.clickEntry(21);
    assert.equal(subtree.statusCode, 200);
    assert.equal(subtree.json().views['fixture.view'].route, 'fixture-view');
    assert.equal(fixture.counts.peak, 3);
  } finally {
    fourth.resolve();
    fourteenth.resolve();
    await Promise.allSettled(reads);
  }
  assert.equal((await reads[3])?.statusCode, 200);
  assert.equal((await reads[13])?.statusCode, 200);
  assert.deepEqual((await reads[10])?.json(), { fragment: null });
  assert.equal(fixture.starts.length, 22);
});

test('a failed plugin index can be retried without reloading the other plugins', async (context) => {
  let failFirstVerification = true;
  const fixture = await coldReader(
    context,
    {
      async verify(slot) {
        if (slot === 3 && failFirstVerification) {
          failFirstVerification = false;
          throw new Error('synthetic bad archive');
        }
      },
    },
    new Set([3, 21]),
  );
  const [failed, healthy] = await Promise.all([fixture.readIndex(3), fixture.readIndex(21)]);
  assert.equal(failed.statusCode, 500);
  assert.equal(healthy.statusCode, 200);
  assert.equal((await fixture.readIndex(3)).statusCode, 200);
  assert.equal((await fixture.clickEntry(21)).statusCode, 200);
  assert.equal(fixture.starts.filter((slot) => slot === 3).length, 2);
  assert.equal(fixture.starts.filter((slot) => slot === 21).length, 1);
  assert.equal(fixture.counts.active, 0);
});
