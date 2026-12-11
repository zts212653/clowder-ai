import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { PluginRuntimeCarrierRouter } from '../../../src/domains/plugin/carrier/runtime-carrier.ts';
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
