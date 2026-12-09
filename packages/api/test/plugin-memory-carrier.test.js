import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import Fastify from 'fastify';
import { resolveMemoryDataLocations } from '../dist/config/memory-data-locations.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import {
  isAdmittedMemoryPackage,
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import { prepareHostInitialPlugins } from '../dist/domains/plugin/manager/initial-plugin-installation.js';
import { memoryRoutes } from '../dist/routes/memory.js';
import { createMemoryRouteProvider } from '../dist/routes/memory-route-provider.js';
import { registerPluginManagerRoutes } from '../dist/routes/plugin-manager-routes.js';
import { catalogEntry, manifest, packageArchive } from './plugin-official-package-installer.fixture.js';

const pluginId = 'official.memory';
const packageName = '@clowder-ai/memory-plugin';

test('the Manager updates a memory worker and restores the previous worker with the same thread data after rejection', async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'memory-carrier-'));
  const threads = new ThreadStore();
  const evidenceDbPath = join(projectRoot, 'evidence.sqlite');
  const memoryData = resolveMemoryDataLocations({ sqlitePath: evidenceDbPath, dataDir: join(projectRoot, 'data') });
  const openRuntime = () => {
    const provider = new MemoryPluginHost();
    return {
      provider,
      runtime: createDormantPluginRuntimeComposition({
        projectRoot,
        messageStore: new MessageStore(),
        threadStore: threads,
        threadOwnerUserId: 'owner',
        memory: { provider, evidenceDbPath, data: memoryData },
      }),
    };
  };
  let { runtime, provider } = openRuntime();
  let app;
  t.after(async () => {
    await app?.close();
    await runtime.shutdown('test');
    await rm(projectRoot, { recursive: true, force: true });
  });

  const artifacts = new Map();
  let published;
  async function publish(version, storageFormat = 1) {
    const descriptor = { ...memoryDescriptor(), operations: MEMORY_HOST_REQUIRED_OPERATIONS, storageFormat };
    const archive = await packageArchive({
      packageManifest: manifest({
        pluginId,
        version,
        name: 'Memory',
        signals: undefined,
        features: [{ id: 'memory', name: 'Memory', resources: [], capabilities: [] }],
        runtime: { transport: 'builtin', entrypoint: 'dist/entrypoint.js', dataDirectory: 'memory' },
      }),
      includeSchema: false,
      extraFiles: {
        'package.json': JSON.stringify({ name: packageName, version, type: 'module' }),
        'dist/entrypoint.js': `
          import { mkdir, readFile, writeFile } from 'node:fs/promises';
          import { join } from 'node:path';
          export default {create() {return {async start(host) {
            if (host.memoryDatabase.canonicalPath !== ${JSON.stringify(evidenceDbPath)}) throw Error('wrong database');
            if (host.memoryData.eventDbPath !== ${JSON.stringify(memoryData.eventDbPath)}) throw Error('wrong event store');
            if (host.memoryData.globalDbPath !== ${JSON.stringify(memoryData.globalDbPath)}) throw Error('wrong global store');
            if (!host.dataPath || host.memoryData.dataDir === host.dataPath) throw Error('deployment paths must stay canonical');
            const path = join(host.dataPath, 'fixture-thread-kv.json');
            await mkdir(host.dataPath, { recursive: true });
            return {actions: {
              'memory.describe'() { return ${JSON.stringify(descriptor)}; },
              async 'memory.dispatch'({operation, input}) {
                const {threadRef, key, value, updatedBy} = input;
                const records = await readFile(path, 'utf8').then(JSON.parse, error => {
                  if (error.code === 'ENOENT') return {};
                  throw error;
                });
                const field = JSON.stringify([threadRef, key]);
                if (operation === 'kv.get') return records[field] ?? null;
                const entry = { key, value, updatedBy, threadId: threadRef, updatedAt: 5 };
                records[field] = entry;
                await writeFile(path, JSON.stringify(records));
                return entry;
              },
            }, async stop(){}};
          }}}};`,
      },
    });
    const archiveUrl = `https://registry.npmjs.org/@clowder-ai/memory-plugin/-/memory-plugin-${version}.tgz`;
    artifacts.set(archiveUrl, archive.bytes);
    published = catalogEntry(archive.integrity, {
      pluginId,
      catalogId: pluginId,
      packageName,
      version,
      archiveUrl,
      presentation: { displayName: 'Memory', publisher: 'Clowder AI' },
    });
    return archive;
  }
  const catalog = { snapshot: async () => ({ entries: [published], status: 'fresh', checkedAt: 100 }) };
  const openManager = (runtime) =>
    createPluginManagerRuntimeComposition({
      runtime,
      catalogProvider: catalog,
      catalogManifests: [],
      threads,
      fetchOfficialArchive: async (entry) => artifacts.get(entry.archiveUrl),
    });
  let managerRuntime = openManager(runtime);
  let { manager } = managerRuntime;
  const caller = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  const openApp = async (provider, manager) => {
    const app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.sessionUserId = request.headers['x-test-session-user'];
    });
    registerPluginManagerRoutes(app, { manager, auditLog: { append: async () => {} } });
    await app.register(memoryRoutes, {
      memoryStore: createMemoryRouteProvider(provider),
      deploymentOwnerUserId: 'owner',
      threadStore: threads,
    });
    return app;
  };
  const install = (payload) =>
    app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: { host: 'localhost:3004', origin: 'http://localhost:5173', 'x-test-session-user': caller },
      remoteAddress: '127.0.0.1',
      payload,
    });
  app = await openApp(provider, manager);

  const read = async (key) => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/memory?threadId=default&key=${key}`,
      headers: { 'x-cat-cafe-user': 'owner' },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().value;
  };
  const write = async (key, value) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory',
      headers: { 'x-cat-cafe-user': 'owner' },
      payload: { threadId: 'default', key, value, updatedBy: 'user' },
    });
    assert.equal(response.statusCode, 201, response.body);
  };

  const a = await publish('0.1.0-candidate.43');
  const first = await prepareHostInitialPlugins({
    runtime,
    managerRuntime,
    catalog,
    signal: new AbortController().signal,
    hostListening: Promise.resolve(),
    loadSelection: async () => ({ schemaVersion: 1, plugins: [{ pluginId, enabled: true }] }),
    onFailure: (_id, error) => {
      throw error;
    },
  });
  await first.activate();
  const installed = (await manager.get(pluginId)).plugin;
  assert.equal(installed.live, 'running');
  await write('before', 'A');

  await publish('0.1.0-candidate.44');
  const newer = published;
  await manager.update(pluginId, {
    expectedVersion: '0.1.0-candidate.44',
    expectedRevision: installed.lifecycleRevision,
  });
  const updated = (await manager.get(pluginId)).plugin;
  assert.equal(updated.pluginInstanceId, installed.pluginInstanceId);
  assert.equal(updated.installedVersion, '0.1.0-candidate.44');
  assert.equal(updated.live, 'running');
  assert.equal(await read('before'), 'A');
  await write('after', 'B');

  const incompatible = await publish('0.1.0-candidate.45', 2);
  assert.equal((await manager.get(pluginId)).plugin.availableVersion, '0.1.0-candidate.45');
  await assert.rejects(
    manager.update(pluginId, { expectedVersion: '0.1.0-candidate.45', expectedRevision: updated.lifecycleRevision }),
  );
  const restored = (await manager.get(pluginId)).plugin;
  assert.equal(restored.installedVersion, '0.1.0-candidate.44');
  assert.equal(restored.live, 'running');
  assert.equal(await read('after'), 'B');

  const path = join(projectRoot, 'verified-a.tgz');
  await writeFile(path, a.bytes);
  const modifiedPath = join(projectRoot, 'modified-a.tgz');
  const modifiedArchive = Buffer.from(a.bytes);
  modifiedArchive[4] ^= 1; // Alter gzip metadata while preserving a readable manifest and entrypoint.
  await writeFile(modifiedPath, modifiedArchive);
  await manager.setEnabled(pluginId, { enabled: false, expectedRevision: restored.lifecycleRevision });
  assert.equal((await manager.get(pluginId)).plugin.live, 'stopped');
  const incompatiblePath = join(projectRoot, 'verified-non-predecessor.tgz');
  await writeFile(incompatiblePath, incompatible.bytes);
  const beforeOffer = await runtime.inventoryStore.snapshot();
  const wrongVersion = await install({ source: { kind: 'local-archive', path: incompatiblePath } });
  assert.equal(wrongVersion.statusCode, 422, wrongVersion.body);
  assert.equal(wrongVersion.json().code, 'UNVERIFIED_OFFICIAL_PREDECESSOR');
  assert.deepEqual(await runtime.inventoryStore.snapshot(), beforeOffer);
  const refused = await install({ source: { kind: 'local-archive', path: modifiedPath } });
  assert.equal(refused.statusCode, 422, refused.body);
  assert.equal(refused.json().code, 'UNVERIFIED_OFFICIAL_PREDECESSOR');
  assert.deepEqual(await runtime.inventoryStore.snapshot(), beforeOffer);

  const source = { kind: 'local-archive', path };
  const offer = await install({ source });
  assert.equal(offer.statusCode, 409, offer.body);
  assert.equal(offer.json().code, 'ARCHIVE_REPLACEMENT_CONFIRMATION_REQUIRED');
  const { confirmation } = offer.json().replacement;
  assert.equal(confirmation.candidatePackageDigest, a.integrity);
  assert.equal(confirmation.pluginInstanceId, installed.pluginInstanceId);
  assert.deepEqual(await runtime.inventoryStore.snapshot(), beforeOffer);
  const fabricated = await install({
    source: { kind: 'local-archive', path: modifiedPath },
    replacement: {
      ...confirmation,
      candidatePackageDigest: `sha512-${createHash('sha512').update(modifiedArchive).digest('base64')}`,
    },
  });
  assert.equal(fabricated.statusCode, 422, fabricated.body);
  assert.equal(fabricated.json().code, 'UNVERIFIED_OFFICIAL_PREDECESSOR');
  assert.deepEqual(await runtime.inventoryStore.snapshot(), beforeOffer);
  const stale = await install({
    source,
    replacement: { ...confirmation, expectedLifecycleRevision: confirmation.expectedLifecycleRevision + 1 },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().code, 'STALE_ARCHIVE_REPLACEMENT');
  assert.deepEqual(await runtime.inventoryStore.snapshot(), beforeOffer);
  const replaced = await install({ source, replacement: confirmation });
  assert.equal(replaced.statusCode, 201, replaced.body);
  const afterReplacement = await runtime.inventoryStore.snapshot();
  const replay = await install({ source, replacement: confirmation });
  assert.equal(replay.statusCode, 409, replay.body);
  assert.equal(replay.json().code, 'STALE_ARCHIVE_REPLACEMENT');
  assert.deepEqual(await runtime.inventoryStore.snapshot(), afterReplacement);

  const rolledBack = (await manager.get(pluginId)).plugin;
  assert.equal(rolledBack.installedVersion, '0.1.0-candidate.43');
  assert.equal(rolledBack.live, 'stopped');
  await manager.setEnabled(pluginId, { enabled: true, expectedRevision: rolledBack.lifecycleRevision });
  assert.equal((await manager.get(pluginId)).plugin.live, 'running');
  const retained = await runtime.inventoryStore.read.packages.get(a.integrity);
  assert.equal(isAdmittedMemoryPackage(retained), true);
  assert.equal(await read('before'), 'A');
  assert.equal(await read('after'), 'B');
  await write('after-rollback', 'A again');

  await app.close();
  app = undefined;
  await runtime.shutdown('memory_rollback_restart');
  ({ runtime, provider } = openRuntime());
  managerRuntime = openManager(runtime);
  ({ manager } = managerRuntime);
  app = await openApp(provider, manager);
  await runtime.recoverAfterRestart();
  await runtime.lifecycle.drainRestartRecovery();

  const recovered = (await manager.get(pluginId)).plugin;
  assert.equal(recovered.pluginInstanceId, installed.pluginInstanceId);
  assert.equal(recovered.installedVersion, '0.1.0-candidate.43');
  assert.equal(recovered.live, 'running');
  assert.equal(await read('after-rollback'), 'A again');
  published = newer;
  await manager.update(pluginId, {
    expectedVersion: '0.1.0-candidate.44',
    expectedRevision: recovered.lifecycleRevision,
  });
  const reupgraded = (await manager.get(pluginId)).plugin;
  assert.equal(reupgraded.pluginInstanceId, installed.pluginInstanceId);
  assert.equal(reupgraded.installedVersion, '0.1.0-candidate.44');
  assert.equal(reupgraded.live, 'running');
  assert.equal(await read('after-rollback'), 'A again');
});
