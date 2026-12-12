import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { PluginRuntimeCarrierRouter } from '../../../src/domains/plugin/carrier/runtime-carrier.ts';
import { createInitialPluginSetup } from '../../../src/domains/plugin/manager/initial-plugin-setup.ts';
import {
  pluginWebhookForwardingRoutes,
  type PluginWebhookForwardingPort,
} from '../../../src/routes/plugin/plugin-webhook-forwarding-routes.ts';

async function forwarding(port: PluginWebhookForwardingPort) {
  const app = Fastify();
  await app.register(pluginWebhookForwardingRoutes, { webhooks: port });
  return app;
}

const unavailableWebhook = () => undefined;

test('a session revoked during activation cannot dispatch an owner webhook, but anonymous reads still work', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let expired = false;
  const calls: string[] = [];
  app.addHook('onRequest', async (request) => {
    expired = false;
    request.sessionUserId = process.env.DEFAULT_OWNER_USER_ID ?? 'owner';
    request.sessionIsLocalOwner = true;
    request.assertSessionCurrent = () => {
      if (expired) throw new Error('Session revoked');
    };
  });
  await app.register(pluginWebhookForwardingRoutes, {
    async waitForPlugin() {
      expired = true;
    },
    webhooks: {
      resolvePluginWebhook: (_id, path) => ({
        contributionId: path,
        path,
        methods: ['GET'],
        anonymous: path === 'public',
        requestBodyLimitBytes: 1024,
      }),
      async callPluginWebhook(_id, contributionId) {
        calls.push(contributionId);
        return { status: 200, body: { live: true } };
      },
    },
  });
  const headers = { host: 'localhost:3004', origin: 'http://localhost:5173' };
  assert.equal((await app.inject({ url: '/api/plugins/test.plugin/private', headers })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/plugins/test.plugin/public', headers })).statusCode, 200);
  assert.deepEqual(calls, ['public']);
});

test('a console read waits for its own bundled webhook, independently of other startup work', async (t) => {
  const app = Fastify();
  const controller = new AbortController();
  let ready = false;
  const setup = createInitialPluginSetup({
    signal: controller.signal,
    async run(progress) {
      progress.planned(['test.plugin', 'other.plugin']);
      await new Promise<void>((resolve) => setImmediate(resolve));
      ready = true;
      progress.completed('test.plugin');
      await new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve()));
    },
    onFailure: (error) => assert.fail(String(error)),
  });
  t.after(async () => {
    controller.abort();
    await app.close();
  });
  await app.register(pluginWebhookForwardingRoutes, {
    waitForPlugin: setup.waitForPlugin,
    webhooks: {
      resolvePluginWebhook: (_id, path) =>
        ready
          ? { contributionId: 'status', path, methods: ['GET'], anonymous: true, requestBodyLimitBytes: 1024 }
          : undefined,
      async pluginWebhookState() {
        return 'starting';
      },
      async callPluginWebhook() {
        return { status: 200, body: { live: true } };
      },
    },
  });
  await app.ready();
  setup.retry();
  const response = await app.inject({ method: 'GET', url: '/api/plugins/test.plugin/scan?view=status' });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { live: true });
  assert.equal(setup.snapshot().pending, 1);
});

test(
  'an enabled plugin whose admission is starting answers its console webhook with 503 PLUGIN_STARTING',
  async (t) => {
    const app = await forwarding({
      resolvePluginWebhook: unavailableWebhook,
      async callPluginWebhook() {
        assert.fail('a starting plugin has no callable webhook yet');
      },
      async pluginWebhookState() {
        return 'starting';
      },
    });
    t.after(() => app.close());

    const response = await app.inject({ method: 'GET', url: '/api/plugins/test.plugin/console/status' });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(response.headers['retry-after'], '1');
    assert.deepEqual(response.json(), {
      error: 'PLUGIN_STARTING',
      code: 'PLUGIN_STARTING',
      retryable: true,
    });
  },
);

test('an outstanding restart beyond the GET wait budget stays retryable until the plugin settles', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const restart = Promise.withResolvers<void>();
  let pending = true;
  const setup = createInitialPluginSetup({
    signal: new AbortController().signal,
    async run() {},
    onFailure: (error) => assert.fail(String(error)),
    pendingRestartResume: (id) => (pending && id === 'test.plugin' ? restart.promise : undefined),
  });
  await app.register(pluginWebhookForwardingRoutes, {
    waitForPlugin: (id) => setup.waitForPlugin(id, 1),
    isPluginPending: setup.isPluginPending,
    webhooks: {
      resolvePluginWebhook: unavailableWebhook,
      async pluginWebhookState() {
        return 'unavailable';
      },
      async callPluginWebhook() {
        assert.fail('a pending plugin cannot be invoked');
      },
    },
  });
  const url = '/api/plugins/test.plugin/scan';
  const response = await app.inject(url);
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '1');
  assert.equal(response.json().code, 'PLUGIN_STARTING');
  assert.equal((await app.inject('/api/plugins/other.plugin/scan')).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url })).statusCode, 404);
  pending = false;
  restart.resolve();
  assert.equal((await app.inject(url)).statusCode, 404);
});

test('the carrier router distinguishes activation-enabling from an absent webhook', async () => {
  const instance = (activationState: string, runtimeState: string) => ({
    pluginInstanceId: 'pi_state',
    pluginId: 'test.plugin',
    packageDigest: 'sha512-state',
    lifecycleState: 'installed',
    configReadiness: 'ready',
    activationState,
    runtimeState,
    lifecycleRevision: 1,
    installedAt: 1,
    updatedAt: 1,
  });
  const routerFor = (candidate: ReturnType<typeof instance> | undefined) =>
    new PluginRuntimeCarrierRouter(
      {
        snapshot: async () => ({
          schemaVersion: 3,
          packages: [],
          instances: candidate ? [candidate] : [],
        }),
      } as never,
    );
  assert.equal(await routerFor(instance('enabling', 'stopped')).pluginWebhookState('test.plugin'), 'starting');
  assert.equal(await routerFor(instance('enabled', 'starting')).pluginWebhookState('test.plugin'), 'starting');
  assert.equal(await routerFor(instance('enabled', 'handshaking')).pluginWebhookState('test.plugin'), 'starting');
  assert.equal(await routerFor(instance('enabled', 'healthy')).pluginWebhookState('test.plugin'), 'unavailable');
  assert.equal(await routerFor(instance('disabled', 'stopped')).pluginWebhookState('test.plugin'), 'unavailable');
  assert.equal(await routerFor(undefined).pluginWebhookState('test.plugin'), 'unavailable');
});

test('an inactive or unknown webhook keeps the truthful 404', async (t) => {
  const app = await forwarding({
    resolvePluginWebhook: unavailableWebhook,
    async callPluginWebhook() {
      assert.fail('no webhook was resolved');
    },
    async pluginWebhookState() {
      return 'unavailable';
    },
  });
  t.after(() => app.close());

  const response = await app.inject({ method: 'GET', url: '/api/plugins/test.plugin/console/status' });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), { error: 'Webhook path not found' });
});
