import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { ExternalPluginLifecycleService } from '../src/domains/plugin/external-plugin-lifecycle.js';
import { HostInventoryControlPlane } from '../src/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../src/domains/plugin/host-inventory/stores.js';
import { createInitialPluginSetup } from '../src/domains/plugin/manager/initial-plugin-setup.js';
import { libraryReadProvider } from '../src/routes/memory/library-read-provider.js';
import { memoryPageReadRoutes } from '../src/routes/memory-page-read.js';
import { projectsBootstrapRoutes } from '../src/routes/projects-bootstrap.js';

test('the initial status wait expiring before admission is retryable only while that install is pending', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const finish = Promise.withResolvers<void>();
  const setup = createInitialPluginSetup({
    signal: new AbortController().signal,
    retryDelays: [],
    async run(progress) {
      progress.planned(['memory', 'other']);
      await finish.promise;
      progress.failed('memory', 'activation-failed');
      progress.completed('other');
    },
    onFailure: (error) => assert.fail(String(error)),
  });
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = 'owner';
  });
  let state: 'ready' | 'unavailable' = 'unavailable';
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    memoryStatus: () => state,
    waitForMemory: () => setup.waitForPlugin('memory', 1),
    initialMemoryPending: () => setup.isPluginPending('memory'),
  });
  setup.retry();
  const url = '/api/memory/status?wait=initial';
  assert.deepEqual((await app.inject({ url })).json(), { state: 'starting', retryable: true });
  state = 'ready';
  assert.deepEqual((await app.inject({ url })).json(), { state: 'ready', retryable: false });
  state = 'unavailable';
  finish.resolve();
  await setup.waitForActive();
  assert.deepEqual((await app.inject({ url })).json(), { state: 'unavailable', retryable: false });
});

test('a completed install still waits for its own enabled provider to resume after restart', async (t) => {
  const pluginId = 'test.memory';
  const digest = `sha512-${createHash('sha512').update(pluginId).digest('base64')}`;
  const store = new MemoryPluginInventoryStore();
  const inventory = new HostInventoryControlPlane(store);
  const { pluginInstanceId } = await inventory.installPackage({
    manifest: {
      pluginId,
      version: '1.0.0',
      contractVersion: '0.1.0',
      name: 'Memory',
      features: [{ id: 'source', name: 'Source', resources: [], capabilities: ['messaging.send'] }],
      runtime: { transport: 'builtin' },
    },
    packagePluginId: pluginId,
    computedPackageDigest: digest,
    expectedPackageDigest: digest,
  });
  const resume = Promise.withResolvers<void>();
  const lifecycle = new ExternalPluginLifecycleService({
    store,
    supervisor: { start: () => resume.promise, async stop() {} },
  });
  const prepared = await lifecycle.prepare(pluginInstanceId, 1);
  await store.transaction(async ({ instances }) => {
    await instances.put({ ...prepared, activationState: 'enabled', runtimeState: 'healthy' });
  });
  const setup = createInitialPluginSetup({
    signal: new AbortController().signal,
    async run() {},
    pendingRestartResume: (id) => lifecycle.pendingRestartResume(id),
    onFailure: (error) => assert.fail(String(error)),
  });
  setup.retry();
  await setup.waitForActive();
  assert.equal(setup.snapshot().status, 'complete');
  assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = 'owner';
  });
  let ready = false;
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    memoryStatus: () => (ready ? 'ready' : 'unavailable'),
    waitForMemory: () => setup.waitForPlugin(pluginId, 1),
    initialMemoryPending: () => setup.isPluginPending(pluginId),
  });
  const url = '/api/memory/status?wait=initial';
  assert.equal(setup.isPluginPending('other.plugin'), false);
  assert.deepEqual((await app.inject({ url })).json(), { state: 'starting', retryable: true });
  let released = false;
  const reader = setup.waitForPlugin(pluginId).then(() => {
    released = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(released, false);
  ready = true;
  resume.resolve();
  await reader;
  assert.equal(setup.isPluginPending(pluginId), false);
  assert.deepEqual((await app.inject({ url })).json(), { state: 'ready', retryable: false });
});

test('owner reads issued during memory activation reach the active provider on the first request', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let revokeDuringWait = false;
  let expired = false;
  app.addHook('onRequest', async (request) => {
    expired = false;
    request.sessionUserId = 'owner';
    request.sessionIsLocalOwner = true;
    request.assertSessionCurrent = () => {
      if (expired) throw new Error('Session revoked');
    };
  });
  let ready = false;
  const waitForMemory = async () => {
    await Promise.resolve();
    ready = true;
    expired = revokeDuringWait;
  };
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    waitForMemory,
    readLibrary: libraryReadProvider(
      {
        async attempt() {
          assert.equal(ready, true);
          assert.equal(expired, false);
          return { status: 'returned', value: { collections: [], defaultTargetCollectionId: null } };
        },
      },
      'owner',
    ),
    recallProvider: {
      async attempt() {
        assert.equal(ready, true);
        assert.equal(expired, false);
        return {
          status: 'returned',
          value: {
            days: 0,
            from: 0,
            to: Date.now(),
            readStatus: 'ready',
            records: [],
            replies: [],
            replyCursors: {},
            next: null,
          },
        };
      },
    },
  });
  await app.register(projectsBootstrapRoutes, {
    waitForMemory,
    stateManager: {
      async getState(projectPath) {
        assert.equal(ready, true);
        assert.equal(expired, false);
        return {
          id: '',
          project_path: projectPath,
          status: 'missing',
          fingerprint: '',
          last_scan_at: null,
          snoozed_until: null,
          docs_indexed: 0,
          docs_total: 0,
          error_message: null,
          summary_json: null,
          created_at: '',
          updated_at: '',
        };
      },
      async snoozeForOwner() {
        assert.fail('a read must not snooze the project');
      },
    },
    bootstrapService: { bootstrap: async () => assert.fail('a read must not start bootstrap') },
    socketManager: { emitToUser: () => {} },
  });
  for (const url of [
    '/api/memory/status?wait=initial',
    '/api/memory/catalog',
    '/api/memory/recall?days=0&threadId=cold&limit=100',
    '/api/projects/index-state?projectPath=' + encodeURIComponent(process.cwd()),
  ]) {
    ready = false;
    revokeDuringWait = false;
    const response = await app.inject({ url });
    assert.equal(response.statusCode, 200, url + ' ' + response.body);
    assert.equal(ready, true);
    revokeDuringWait = true;
    const revoked = await app.inject({ url });
    assert.equal(revoked.statusCode, 401, url + ' ' + revoked.body);
  }
});

async function setup() {
  const app = Fastify();
  const maintenanceCalls: unknown[] = [];
  let maintenanceEnabled = true;
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    readLibrary: libraryReadProvider(
      {
        async attempt(command, caller) {
          assert.equal(caller.userId, 'owner');
          await caller.assertCurrent();
          if (command.operation === 'library.page_overview') {
            return {
              status: 'returned',
              value: {
                collections: [
                  {
                    id: 'project:public',
                    name: '公共资料库',
                    kind: 'project',
                    visibility: 'public',
                    status: 'active',
                    readStatus: 'ready',
                    docCount: 1,
                    lastDocumentUpdatedAt: '2026-09-01',
                  },
                ],
                defaultTargetCollectionId: 'project:public',
              },
            };
          }
          assert.equal(command.operation, 'library.feed');
          return {
            status: 'returned',
            value: {
              pending: [],
              processed: [
                {
                  id: 'm1',
                  content: '教训内容',
                  kind: 'lesson',
                  createdAt: '2026-10-01',
                  sourceCollectionId: null,
                  sourceVisibility: null,
                  collectionName: null,
                  state: '已批准 · 收录结果没有记录',
                  pending: false,
                  settled: true,
                },
              ],
            },
          };
        },
      },
      'owner',
    ),
    provider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        maintenanceCalls.push([command, caller.userId, caller.catId, caller.threadId]);
        if (!maintenanceEnabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        if (command.operation === 'event.brake_source')
          return {
            status: 'returned',
            value: { title: 'Owner thread', canOpen: true, threadId: 'thread', messageId: 'message' },
          };
        const checks = (['constitutional', 'contradictions', 'overdue', 'unverified', 'stale', 'orphan'] as const).map(
          (key) => ({ key, label: key, count: key === 'orphan' ? 2 : 0 }),
        );
        return {
          status: 'returned',
          value: { checks, pendingChecks: 1, passedChecks: 5, generatedAt: '2026-10-01' },
        };
      },
    },
  });
  await app.ready();
  return {
    app,
    maintenanceCalls,
    disableMaintenance: () => {
      maintenanceEnabled = false;
    },
  };
}
test('owner read works outside loopback; unauthenticated and other sessions fail closed for all projections', async () => {
  const { app } = await setup();
  try {
    for (const url of [
      '/api/memory/catalog',
      '/api/memory/library-feed',
      '/api/memory/maintenance',
      '/api/memory/brakes/e1/source',
    ]) {
      assert.equal((await app.inject({ url, remoteAddress: '10.0.0.2' })).statusCode, 401);
      assert.equal((await app.inject({ url, headers: { 'x-cat-cafe-user': 'owner' } })).statusCode, 401);
      assert.equal((await app.inject({ url, headers: { 'x-test-session': 'other' } })).statusCode, 403);
    }
    const res = await app.inject({
      url: '/api/memory/catalog',
      headers: { 'x-test-session': 'owner' },
      remoteAddress: '10.0.0.2',
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().collections[0].docCount, 1);
    assert.equal(res.json().collections[0].lastDocumentUpdatedAt, '2026-09-01');
    assert.equal('lastIndexedAt' in res.json().collections[0], false);
    assert.equal(res.body.includes('/secret/path'), false);
    assert.equal(res.body.includes('public-feature'), false);
  } finally {
    await app.close();
  }
});
test('approved candidate is not called collected; private orphan candidate is withheld; source refs are not exported', async () => {
  const { app } = await setup();
  try {
    const result = await app.inject({ url: '/api/memory/library-feed', headers: { 'x-test-session': 'owner' } });
    assert.equal(result.json().pending.length, 0);
    assert.equal(result.json().processed[0].state, '已批准 · 收录结果没有记录');
    assert.equal(result.body.includes('外人私有'), false);
    assert.equal(result.body.includes('private raw ref'), false);
  } finally {
    await app.close();
  }
});
test('maintenance forwards the authenticated owner and returns the plugin categories', async () => {
  const { app, maintenanceCalls } = await setup();
  try {
    const response = await app.inject({ url: '/api/memory/maintenance', headers: { 'x-test-session': 'owner' } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().checks.length, 6);
    assert.equal(response.json().pendingChecks, 1);
    assert.equal(response.body.includes('public-feature'), false);
    assert.equal(response.body.includes('knowledgeFeed'), false);
    assert.equal('lastRebuildAt' in response.json(), false);
    assert.deepEqual(maintenanceCalls, [[{ operation: 'f163.maintenance', input: {} }, 'owner', 'user', 'default']]);
  } finally {
    await app.close();
  }
});
test('disabled maintenance returns 503', async () => {
  const { app, disableMaintenance } = await setup();
  try {
    disableMaintenance();
    assert.equal(
      (await app.inject({ url: '/api/memory/maintenance', headers: { 'x-test-session': 'owner' } })).statusCode,
      503,
    );
  } finally {
    await app.close();
  }
});

test('brake source dispatches only its event id under the current owner session', async () => {
  const { app, maintenanceCalls, disableMaintenance } = await setup();
  const url = '/api/memory/brakes/e1/source';
  const headers = { 'x-test-session': 'owner' };
  try {
    assert.deepEqual((await app.inject({ url, headers })).json(), {
      title: 'Owner thread',
      canOpen: true,
      threadId: 'thread',
      messageId: 'message',
    });
    assert.deepEqual(maintenanceCalls, [
      [{ operation: 'event.brake_source', input: { eventId: 'e1' } }, 'owner', 'user', 'default'],
    ]);
    disableMaintenance();
    assert.equal((await app.inject({ url, headers })).statusCode, 503);
  } finally {
    await app.close();
  }
});

test('memory read surfaces distinguish an activating plugin from a permanently unavailable one', async () => {
  let state: 'ready' | 'starting' | 'unavailable' = 'starting';
  const failed = { status: 'failed' as const, effect: 'not_started' as const };
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    memoryStatus: () => state,
    recallProvider: { attempt: async () => failed },
    readLibrary: libraryReadProvider({ attempt: async () => failed }, 'owner', () => state),
  });
  const headers = { 'x-test-session': 'owner' };
  try {
    const status = await app.inject({ url: '/api/memory/status', headers });
    assert.equal(status.statusCode, 200);
    assert.deepEqual(status.json(), { state: 'starting', retryable: true });

    const recall = await app.inject({ url: '/api/memory/recall?days=7', headers });
    assert.equal(recall.statusCode, 503);
    assert.equal(recall.headers['retry-after'], '2');
    assert.equal(recall.json().code, 'memory_plugin_starting');
    assert.equal(recall.json().retryable, true);

    const catalog = await app.inject({ url: '/api/memory/catalog', headers });
    assert.equal(catalog.statusCode, 503);
    assert.equal(catalog.json().code, 'memory_plugin_starting');
    assert.equal(catalog.headers['retry-after'], '2');

    state = 'unavailable';
    const unavailable = await app.inject({ url: '/api/memory/recall?days=7', headers });
    assert.equal(unavailable.statusCode, 503);
    assert.equal(unavailable.json().code, 'memory_plugin_unavailable');
    assert.equal(unavailable.json().retryable, false);
    assert.equal(unavailable.headers['retry-after'], undefined);
  } finally {
    await app.close();
  }
});
