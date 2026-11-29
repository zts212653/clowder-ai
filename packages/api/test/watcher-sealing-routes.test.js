import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import { MemoryWatcherSealingStore } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-store.js';
import { WatcherSealingStudy } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-study.js';
import { watcherSealingRoutes } from '../dist/routes/watcher-sealing.js';

const USER = process.env.DEFAULT_OWNER_USER_ID ?? 'default-user';
const headers = { host: 'localhost', origin: 'http://localhost:3171', 'x-fixture-session': USER };
async function fixture(persistent = true) {
  const app = Fastify(),
    configs = new MemoryConciergeConfigStore();
  const store = new MemoryWatcherSealingStore();
  const study = new WatcherSealingStudy(
    store,
    () => 100,
    () => 'fixed',
  );
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  await app.register(watcherSealingRoutes, { configs, study, persistent });
  return {
    app,
    configs,
    store,
    study,
    put: (payload, extra = {}) =>
      app.inject({ method: 'PUT', url: '/api/watcher/session-sealing', headers: { ...headers, ...extra }, payload }),
  };
}
test('sealing settings need the person session/local origin and cannot reopen household watching', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  assert.equal((await f.app.inject('/api/watcher/session-sealing')).statusCode, 401);
  assert.equal(
    (await f.app.inject({ url: '/api/watcher/session-sealing', headers: { ...headers, 'x-callback-token': 'x' } }))
      .statusCode,
    403,
  );
  assert.equal(
    (await f.put({ expectedRevision: 0, enabled: true }, { origin: 'https://foreign.invalid' })).statusCode,
    403,
  );
  const before = await f.configs.get(USER);
  assert.equal((await f.put({ expectedRevision: 0, enabled: true })).statusCode, 409);
  assert.deepEqual(await f.configs.get(USER), before);
  assert.equal(await f.store.read(USER), null);
  assert.equal((await f.put({ expectedRevision: 0, enabled: false, thresholdTokens: 100000 })).statusCode, 200);
  assert.equal((await f.store.read(USER)).startedAt, undefined);
});
test('setting control and group writes leave household preferences untouched', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  await f.configs.updateWatcherConfig(USER, 0, { enabled: true });
  const before = await f.configs.get(USER);
  assert.equal((await f.put({ expectedRevision: 0, enabled: true, seed: 'pick-a-group' })).statusCode, 400);
  assert.equal((await f.put({ expectedRevision: 0, enabled: true, thresholdTokens: 9000 })).statusCode, 400);
  const enabled = await f.put({ expectedRevision: 0, enabled: true, thresholdTokens: 150000 });
  assert.equal(enabled.statusCode, 200, enabled.body);
  await f.study.prepare(USER, 't', async () => ({ threadId: 't', stratum: 'short', preWorkRounds: 1 }));
  const assignments = (await f.store.read(USER)).assignments;
  const disabled = await f.put({ expectedRevision: 1, enabled: false });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json().study.effectiveEnabled, false);
  assert.deepEqual((await f.store.read(USER)).assignments, assignments);
  assert.deepEqual(await f.configs.get(USER), before);
  assert.equal((await f.put({ expectedRevision: 1, enabled: true })).statusCode, 409);
});
test('a transient store cannot enable an unrecorded trial', async (t) => {
  const f = await fixture(false);
  t.after(() => f.app.close());
  await f.configs.updateWatcherConfig(USER, 0, { enabled: true });
  assert.equal((await f.put({ expectedRevision: 0, enabled: true })).statusCode, 503);
  assert.equal(await f.store.read(USER), null);
});
