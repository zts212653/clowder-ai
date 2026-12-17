import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';
import { type PluginPdlFragment } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { validateHostPluginManifest } from '../src/domains/plugin/desktop-window-runtime/presentation-manifest.js';
import {
  HostInventoryControlPlane,
  MemoryPluginInventoryStore,
  parsePluginInventorySnapshot,
} from '../src/domains/plugin/host-inventory/index.js';
import { createInitialPluginSetup } from '../src/domains/plugin/manager/initial-plugin-setup.js';
import { PluginManagerService } from '../src/domains/plugin/manager/plugin-manager-service.js';
import { registerPluginManagerRoutes } from '../src/routes/plugin-manager-routes.js';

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
const manifest = {
  pluginId: 'dev.clowder.spaces',
  version: '1.0.0',
  contractVersion: '0.1.0',
  name: 'Spaces',
  features: [{ id: 'messaging', name: 'Messaging', resources: [], capabilities: ['messaging.send'] }],
  runtime: { transport: 'builtin' },
};
// A plugin's console is its package's console/pdl.yaml (read beside console/i18n and console/components).
const consoleFiles = async (pluginId: string) => (pluginId === manifest.pluginId ? { pdl } : {});

it('admits the package manifest without weakening base manifest or package identity checks', async () => {
  const accepted = validateHostPluginManifest(manifest);
  assert.equal(accepted.valid, true);
  assert.equal(
    validateHostPluginManifest({ ...manifest, runtime: { transport: 'stdio', entrypoint: '../outside.js' } }).valid,
    false,
  );
  assert.equal(validateHostPluginManifest({ ...manifest, unexpected: true }).valid, false);
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const digest = `sha512-${createHash('sha512').update('pdl-archive-bytes').digest('base64')}`;
  const otherDigest = `sha512-${createHash('sha512').update('different-archive').digest('base64')}`;
  await assert.rejects(
    control.installPackage({
      manifest,
      packagePluginId: manifest.pluginId,
      computedPackageDigest: digest,
      expectedPackageDigest: otherDigest,
    }),
    { code: 'PACKAGE_DIGEST_MISMATCH' },
  );
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  const snapshot = await inventory.snapshot();
  const restored = parsePluginInventorySnapshot(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(restored.packages[0]!.manifest, manifest);
});

it('exposes only current admitted installed fragments through the authenticated manager endpoint', async () => {
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const digest = `sha512-${createHash('sha512').update('spaces').digest('base64')}`;
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  let snapshot = await inventory.snapshot();
  const manager = new PluginManagerService({
    inventory: { snapshot: async () => snapshot },
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles,
  });
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    if (request.headers['x-test-session-user'] === 'owner') request.sessionUserId = 'owner';
  });
  registerPluginManagerRoutes(app, { manager });
  try {
    const url = '/api/plugin-manager/pdl';
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
    const response = await app.inject({ method: 'GET', url, headers: { 'x-test-session-user': 'owner' } });
    assert.equal(response.statusCode, 200, response.body);
    // The index registers at start: view content waits in the subtree, read on first projection.
    const { subtree: revision, ...index } = response.json().fragments[manifest.pluginId];
    assert.deepEqual(index, {
      ...pdl,
      views: { 'test.page': { route: 'test-view' }, 'test.client': pdl.views!['test.client'] },
    });
    assert.match(revision, /^[0-9a-f]{64}$/);
    const subtree = await app.inject({
      method: 'GET',
      url: `${url}/${manifest.pluginId}`,
      headers: { 'x-test-session-user': 'owner' },
    });
    assert.equal(subtree.statusCode, 200, subtree.body);
    assert.deepEqual(subtree.json(), { views: pdl.views });
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `${url}/dev.clowder.absent`,
          headers: { 'x-test-session-user': 'owner' },
        })
      ).statusCode,
      404,
    );
    // Disabled intent does not discard the manifest: the engine owns enable/disable projection.
    assert.equal(snapshot.instances[0]!.activationState, 'disabled');
    const fragment = (await manager.pdl()).fragments[manifest.pluginId]!;
    fragment.id = 'mutated';
    assert.equal((await manager.pdl()).fragments[manifest.pluginId]!.id, pdl.id);
    snapshot = {
      ...snapshot,
      instances: snapshot.instances.map((instance) => ({ ...instance, lifecycleState: 'retired' as const })),
    };
    assert.deepEqual(await manager.pdl(), { fragments: {} });
  } finally {
    await app.close();
  }
});

it('only a request-bearing subtree waits for restart, leaving the index and static views available', async (t) => {
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const dynamicId = manifest.pluginId;
  const staticId = 'dev.clowder.static';
  for (const pluginId of [dynamicId, staticId]) {
    const digest = `sha512-${createHash('sha512').update(pluginId).digest('base64')}`;
    await control.installPackage({
      manifest: { ...manifest, pluginId },
      packagePluginId: pluginId,
      computedPackageDigest: digest,
      expectedPackageDigest: digest,
    });
  }
  const requests = { status: { path: 'status' } };
  const manager = new PluginManagerService({
    inventory,
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles: async (id) => ({ pdl: id === dynamicId ? { ...pdl, requests } : pdl }),
  });
  const activation = Promise.withResolvers<void>();
  const setup = createInitialPluginSetup({
    signal: new AbortController().signal,
    async run() {},
    onFailure: (error) => assert.fail(String(error)),
    pendingRestartResume: () => activation.promise,
  });
  const waiting = Promise.withResolvers<void>();
  const waits: string[] = [];
  const app = Fastify();
  t.after(() => {
    activation.resolve();
    return app.close();
  });
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = 'owner';
    request.assertSessionCurrent = () => {
      if (request.headers['x-expire']) throw new Error('Session revoked');
    };
  });
  registerPluginManagerRoutes(app, {
    manager,
    initialSetup: {
      ...setup,
      async waitForPlugin(id, timeoutMs) {
        waits.push(id);
        waiting.resolve();
        assert.ok(timeoutMs && timeoutMs > 0 && timeoutMs <= 20_000);
        await setup.waitForPlugin(id, timeoutMs);
      },
    },
  });
  const path = '/api/plugin-manager/pdl/';
  for (const id of [dynamicId, staticId]) assert.equal((await app.inject(path + id + '/index')).statusCode, 200);
  assert.deepEqual(waits, []);
  const pending = app.inject(path + dynamicId).then((response) => response);
  await Promise.race([waiting.promise, pending]);
  assert.deepEqual(waits, [dynamicId]);
  assert.equal((await app.inject(path + staticId)).statusCode, 200);
  assert.equal((await app.inject(path + dynamicId + '/index')).statusCode, 200);
  assert.deepEqual(waits, [dynamicId]);
  activation.resolve();
  assert.deepEqual((await pending).json().requests, requests);
  const revoked = await app.inject({ url: path + dynamicId, headers: { 'x-expire': '1' } });
  assert.equal(revoked.statusCode, 401);
});

it('reuses an unchanged installed console fragment and invalidates it on a lifecycle revision change', async () => {
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const digest = `sha512-${createHash('sha512').update('pdl-fragment-cache').digest('base64')}`;
  await control.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  let snapshot = await inventory.snapshot();
  let reads = 0;
  const manager = new PluginManagerService({
    inventory: { snapshot: async () => snapshot },
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles: async (pluginId) => {
      reads++;
      return pluginId === manifest.pluginId ? { pdl } : {};
    },
  });

  assert.ok((await manager.pdlIndex(manifest.pluginId)).fragment);
  assert.ok((await manager.pdlIndex(manifest.pluginId)).fragment);
  assert.equal(reads, 1, 'a repeated index read must reuse the installed console fragment');

  snapshot = {
    ...snapshot,
    instances: snapshot.instances.map((instance) => ({
      ...instance,
      lifecycleRevision: instance.lifecycleRevision + 1,
    })),
  };
  assert.ok((await manager.pdlIndex(manifest.pluginId)).fragment);
  assert.equal(reads, 2, 'a changed lifecycle revision must invalidate the cached fragment');
});

it('serves an installed plugin console: the package console files (pdl.yaml, i18n, components)', async () => {
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const github = {
    ...manifest,
    pluginId: 'official.github-operations',
    name: 'GitHub Operations',
  };
  const githubPdl = {
    ns: 'github',
    views: { 'github.community': { blocks: [{ type: 'text', text: 't:github.title' }] } },
  };
  const digest = `sha512-${createHash('sha512').update('github-console').digest('base64')}`;
  await control.installPackage({
    manifest: github,
    packagePluginId: github.pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  const snapshot = await inventory.snapshot();
  const manager = new PluginManagerService({
    inventory: { snapshot: async () => snapshot },
    catalog: { snapshot: async () => ({ candidates: [], status: 'fresh', refreshedAt: 1 }) },
    consoleFiles: async (pluginId) =>
      pluginId === github.pluginId
        ? {
            pdl: githubPdl,
            components: { js: ["PDL_COMPONENTS['plugin:x/card'] = () => '';"], css: [] },
            i18n: { zh: { title: '社区' } },
          }
        : {},
  });
  const fragment = (await manager.pdl()).fragments[github.pluginId]!;
  assert.equal(fragment.ns, 'github');
  assert.equal((fragment.i18n!.zh as { title: unknown }).title, '社区');
  assert.equal(fragment.components, undefined);
  const subtree = await manager.pdlSubtree(github.pluginId);
  assert.ok(subtree.views!['github.community']!.blocks);
  assert.match(subtree.components!.js[0]!, /plugin:x\/card/);
});
