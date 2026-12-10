import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { createInitialPluginSetup } from '../../../dist/domains/plugin/manager/initial-plugin-setup.js';
import { registerPluginManagerRoutes } from '../../../dist/routes/plugin-manager-routes.js';

test('initial setup reports partial progress, retries automatically, and joins an active attempt', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  const setup = createInitialPluginSetup({
    signal: controller.signal,
    retryDelays: [10],
    async run(progress) {
      attempts += 1;
      if (attempts === 1) {
        progress.planned(['test.offline', 'test.remote']);
        progress.completed('test.offline');
        progress.failed('test.remote', 'release-unavailable');
        return;
      }
      progress.planned(['test.remote']);
      entered.resolve();
      await release.promise;
      progress.completed('test.remote');
    },
    onFailure: assert.fail,
  });
  assert.equal(setup.snapshot().status, 'idle');
  assert.equal(setup.retry().status, 'running');
  await setup.waitForActive();
  assert.deepEqual(setup.snapshot(), {
    status: 'partial',
    total: 2,
    completed: 1,
    pending: 0,
    failed: [{ pluginId: 'test.remote', reason: 'release-unavailable' }],
    lastAttemptAt: setup.snapshot().lastAttemptAt,
  });

  // Keep the test process alive while the production retry timer stays unref'd.
  await Promise.race([
    entered.promise,
    sleep(1_000, undefined, { ref: true }).then(() => assert.fail('Retry did not run')),
  ]);
  assert.equal(setup.retry().status, 'running');
  assert.equal(attempts, 2);
  release.resolve();
  await setup.waitForActive();
  assert.equal(setup.snapshot().status, 'complete');
  assert.equal(setup.snapshot().completed, 2);
  assert.deepEqual(setup.snapshot().failed, []);
});

test('backoff is bounded and abort cancels a scheduled retry', async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    let attempts = 0;
    const exhausted = Promise.withResolvers();
    const setup = createInitialPluginSetup({
      signal: controller.signal,
      retryDelays: [5, 10, 20],
      async run() {
        attempts += 1;
        if (attempts === 4) exhausted.resolve();
        throw new Error('offline');
      },
      onFailure() {},
    });
    setup.retry();
    await setup.waitForActive();
    assert.equal(setup.snapshot().status, 'failed');
    if (abort) controller.abort();
    else
      await Promise.race([
        exhausted.promise,
        sleep(1_000, undefined, { ref: true }).then(() => assert.fail('Backoff incomplete')),
      ]);
    await sleep(50);
    assert.equal(attempts, abort ? 1 : 4);
    controller.abort();
  }
});

test('the setup retry route recovers a failed run and rejects unauthorized writes', async (t) => {
  const controller = new AbortController();
  let offline = true;
  let attempts = 0;
  const setup = createInitialPluginSetup({
    signal: controller.signal,
    retryDelays: [60_000],
    async run(progress) {
      attempts += 1;
      if (offline) throw new Error('selection offline');
      progress.planned(['test.required']);
      progress.completed('test.required');
    },
    onFailure() {},
  });
  const app = Fastify();
  t.after(async () => {
    controller.abort();
    await app.close();
  });
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
  app.addHook('preHandler', async (request) => {
    const user = request.headers['x-test-session-user'];
    if (typeof user === 'string') request.sessionUserId = user;
  });
  registerPluginManagerRoutes(app, { manager: {}, initialSetup: setup });
  const url = '/api/plugin-manager/initial-setup';
  const headers = { host: 'localhost:3004', origin: 'http://localhost:5173', 'x-test-session-user': owner };
  setup.retry();
  await setup.waitForActive();
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url, headers })).json().status, 'failed');
  assert.equal(
    (await app.inject({ method: 'POST', url: url + '/retry', headers: { ...headers, origin: 'https://example.test' } }))
      .statusCode,
    403,
  );
  assert.equal(attempts, 1);
  offline = false;
  const retry = await app.inject({ method: 'POST', url: url + '/retry', headers });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().status, 'running');
  await setup.waitForActive();
  assert.equal((await app.inject({ url, headers })).json().status, 'complete');
  assert.equal(attempts, 2);
});
