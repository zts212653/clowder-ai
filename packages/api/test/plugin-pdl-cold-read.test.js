import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import fastifyCookie from '@fastify/cookie';
import Fastify from 'fastify';
import { HostInventoryControlPlane, MemoryPluginInventoryStore } from '../dist/domains/plugin/host-inventory/index.js';
import { StaticOfficialPluginCatalog } from '../dist/domains/plugin/manager/official-catalog-provider.js';
import { PluginManagerService } from '../dist/domains/plugin/manager/plugin-manager-service.js';
import { PluginManagerPackageAssetService } from '../dist/domains/plugin/manager/plugin-package-assets.js';
import { sessionAuthPlugin, sessionRoute } from '../dist/infrastructure/session-auth.js';
import { registerPluginManagerRoutes } from '../dist/routes/plugin-manager-routes.js';

const path = '/api/plugin-manager/pdl';

async function coldReader(context, verify, pdlSlots) {
  // The same 22 installed packages and 6 console/pdl.yaml files as the #2102 replay.
  const root = await mkdtemp(join(tmpdir(), 'pdl-cold-read-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const packageRoots = new Map();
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
  const starts = [];
  const finishes = new Set();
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
        starts.push(slot);
        counts.peak = Math.max(counts.peak, ++counts.active);
        return {
          manifest,
          rootDir,
          async verifyIntegrity() {
            await verify(slot);
          },
          async release() {
            counts.active--;
            finishes.add(slot);
          },
        };
      },
    },
  });
  const manager = new PluginManagerService({
    inventory,
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles: (pluginId) => assets.readConsole(pluginId),
  });
  const app = Fastify();
  await app.register(fastifyCookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute);
  context.after(() => app.close());
  registerPluginManagerRoutes(app, { manager });
  const session = await app.inject('/api/session');
  const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
  const pluginIds = snapshot.instances.map(({ pluginId }) => pluginId);
  const readIndex = (slot) => app.inject({ url: `${path}/${pluginIds[slot]}/index`, headers: { cookie } });
  const clickEntry = (slot) => app.inject({ url: `${path}/${pluginIds[slot]}`, headers: { cookie } });
  return { app, readIndex, clickEntry, starts, finishes, counts };
}

test('isolated PDL exposes a later healthy index and subtree while reads 4 and 14 are held', async (context) => {
  const fourth = Promise.withResolvers();
  const fourteenth = Promise.withResolvers();
  const fixture = await coldReader(
    context,
    (slot) => (slot === 3 ? fourth.promise : slot === 13 ? fourteenth.promise : Promise.resolve()),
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
    assert.equal(fixture.finishes.has(3) || fixture.finishes.has(13), false);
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
    async (slot) => {
      if (slot === 3 && failFirstVerification) {
        failFirstVerification = false;
        throw new Error('synthetic bad archive');
      }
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
