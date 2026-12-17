import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginManagerDetail } from '@cat-cafe/shared';
import Fastify, { type FastifyRequest } from 'fastify';
import type { PluginInventorySnapshot } from '../../src/domains/plugin/host-inventory/types.js';
import {
  type PluginManagerCatalogSnapshot,
  PluginManagerService,
} from '../../src/domains/plugin/manager/plugin-manager-service.js';
import { registerPluginManagerReadRoutes } from '../../src/routes/plugin-manager-read-routes.js';
import type { PluginManagerRouteOptions } from '../../src/routes/plugin-manager-routes.js';

const ownerUserId = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
const readHeaders = { 'x-test-session-user': ownerUserId };

const emptyInventory: PluginInventorySnapshot = {
  schemaVersion: 1,
  packages: [],
  instances: [],
};

const installed: PluginManagerDetail = {
  pluginId: 'official.installed',
  pluginInstanceId: 'pi-installed',
  displayName: 'Installed Plugin',
  source: { kind: 'local-archive', packageName: '@test/installed', trust: 'unverified' },
  availableVersion: '1.0.0',
  installedVersion: '1.0.0',
  packageDigest: null,
  artifact: 'installed',
  config: 'ready',
  auth: 'not-required',
  intent: 'enabled',
  live: 'running',
  lifecycleRevision: 3,
  capabilitySummary: [],
  actions: { install: false, setEnabled: true, uninstall: true, blockingReasons: [] },
  capabilities: [],
  configFields: [],
};

const catalogOnlyCandidate = {
  catalogId: 'published-video',
  pluginId: 'official.video',
  packageName: '@clowder-ai/video',
  version: '1.0.0',
  packageDigest: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
  displayName: 'Video Analysis',
  ownerAuthRequired: false,
};

type DetailAppOptions = Pick<PluginManagerRouteOptions, 'bindings'>;

function detailApp(manager: PluginManagerService, extra: DetailAppOptions = {}) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const raw = request.headers['x-test-session-user'];
    if (typeof raw === 'string' && raw.trim())
      (request as FastifyRequest & { sessionUserId?: string }).sessionUserId = raw.trim();
  });
  registerPluginManagerReadRoutes(app, { manager, ...extra });
  return app;
}

test('an installed plugin detail resolves locally while online discovery is still pending', async () => {
  let onlineSnapshotReads = 0;
  let localSnapshotReads = 0;
  let releaseOnline: ((snapshot: PluginManagerCatalogSnapshot) => void) | undefined;
  const pendingOnline = new Promise<PluginManagerCatalogSnapshot>((resolve) => {
    releaseOnline = resolve;
  });
  const calls: string[] = [];
  const manager = new PluginManagerService({
    catalog: {
      snapshot: async () => {
        onlineSnapshotReads++;
        return pendingOnline;
      },
      localSnapshot: async () => {
        localSnapshotReads++;
        return { candidates: [], status: 'stale', refreshedAt: null };
      },
    },
    inventory: { snapshot: async () => emptyInventory },
    installedPackages: {
      list: async () => {
        calls.push('installed-packages');
        return [installed];
      },
    },
  });
  const app = detailApp(manager, {
    bindings: {
      list: async (pluginId, owner) => {
        calls.push(`bindings:${pluginId}:${owner}`);
        return [{ key: 'room', threadId: 'thread-1', threadTitle: null, createdAt: 1 }];
      },
      disconnect: async () => false,
    },
  });
  try {
    const raced = await Promise.race([
      app.inject({ method: 'GET', url: '/api/plugin-manager/plugins/official.installed', headers: readHeaders }),
      new Promise((resolve) => setTimeout(() => resolve('online-catalog-was-awaited'), 2_000)),
    ]);
    if (typeof raced === 'string') assert.fail('installed plugin detail must not await online catalog discovery');
    assert.equal(raced.statusCode, 200, raced.payload);
    const body = raced.json();
    assert.equal(body.plugin.pluginId, 'official.installed');
    assert.equal(body.plugin.artifact, 'installed');
    assert.equal(body.catalog.status, 'stale', 'the local projection catalog state is reported');
    assert.deepEqual(body.plugin.bindings, [{ key: 'room', threadId: 'thread-1', threadTitle: null, createdAt: 1 }]);
    assert.equal(onlineSnapshotReads, 0, 'an installed detail must not read the online catalog');
    assert.equal(localSnapshotReads, 1);
    assert.deepEqual(calls, ['installed-packages', `bindings:official.installed:${ownerUserId}`]);
  } finally {
    releaseOnline?.({ candidates: [], status: 'unavailable', refreshedAt: null });
    await app.close();
  }
});

test('an unknown plugin still maps to not found while the online catalog is unreachable', async () => {
  let onlineSnapshotReads = 0;
  const manager = new PluginManagerService({
    catalog: {
      snapshot: async () => {
        onlineSnapshotReads++;
        throw new Error('offline catalog');
      },
      localSnapshot: async () => ({ candidates: [], status: 'unavailable', refreshedAt: null }),
    },
    inventory: { snapshot: async () => emptyInventory },
    installedPackages: { list: async () => [] },
  });
  const app = detailApp(manager);
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.missing',
      headers: readHeaders,
    });
    assert.equal(response.statusCode, 404, response.payload);
    assert.equal(response.json().code, 'PLUGIN_NOT_FOUND');
    assert.equal(onlineSnapshotReads, 1, 'only a locally unknown plugin reaches online discovery');
  } finally {
    await app.close();
  }
});

test('a catalog-only candidate still falls back to the online catalog projection', async () => {
  let onlineSnapshotReads = 0;
  const manager = new PluginManagerService({
    catalog: {
      snapshot: async () => {
        onlineSnapshotReads++;
        return { candidates: [catalogOnlyCandidate], status: 'fresh', refreshedAt: 2_000 };
      },
      localSnapshot: async () => ({ candidates: [], status: 'loading', refreshedAt: null }),
    },
    inventory: { snapshot: async () => emptyInventory },
    installedPackages: { list: async () => [] },
  });
  const app = detailApp(manager);
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.video',
      headers: readHeaders,
    });
    assert.equal(response.statusCode, 200, response.payload);
    const body = response.json();
    assert.equal(body.plugin.pluginId, 'official.video');
    assert.equal(body.plugin.source.kind, 'catalog');
    assert.equal(body.catalog.status, 'fresh');
    assert.equal(onlineSnapshotReads, 1);
  } finally {
    await app.close();
  }
});

test('the detail route uses the local-first Manager read and never the online projection', async () => {
  const calls: string[] = [];
  const manager = {
    getInstalled: async (pluginId: string) => {
      calls.push(`get-installed:${pluginId}`);
      return { plugin: installed, catalog: { status: 'loading', refreshedAt: null } };
    },
    get: async () => {
      calls.push('online-get');
      throw new Error('the online projection must not be read for an installed plugin');
    },
  } as unknown as PluginManagerService;
  const app = detailApp(manager);
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.installed',
      headers: readHeaders,
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(calls, ['get-installed:official.installed']);
  } finally {
    await app.close();
  }
});
