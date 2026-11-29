import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookiePlugin from '@fastify/cookie';
import Fastify from 'fastify';

const { sessionAuthPlugin, sessionRoute } = await import('../dist/infrastructure/session-auth.js');
const { selfEffortSettingsRoutes } = await import('../dist/routes/self-effort-settings.js');
const { SelfEffortSettingsService } = await import(
  '../dist/domains/cats/services/self-effort/SelfEffortSettingsService.js'
);
const { SelfEffortSettingsStore, selfEffortPreferenceKey } = await import(
  '../dist/domains/cats/services/self-effort/SelfEffortSettingsStore.js'
);

function memoryStore() {
  const values = new Map();
  return {
    values,
    get: async (userId, catId) => values.get(`${userId}:${catId}`),
    set: async (userId, catId, enabled) => void values.set(`${userId}:${catId}`, enabled),
  };
}

test('F262 Phase C: the switch defaults ON for supported members, an explicit choice wins, and disabling is always allowed', async () => {
  const store = memoryStore();
  const service = new SelfEffortSettingsService({ store, isSupported: (catId) => catId === 'sonnet' });

  assert.deepEqual(await service.get('owner', 'sonnet'), { catId: 'sonnet', supported: true, enabled: true });
  assert.equal(await service.isEnabled('owner', 'sonnet'), true);

  assert.deepEqual(await service.set('owner', 'sonnet', false), { catId: 'sonnet', supported: true, enabled: false });
  assert.equal(await service.isEnabled('owner', 'sonnet'), false);
  assert.deepEqual(await service.set('owner', 'sonnet', true), { catId: 'sonnet', supported: true, enabled: true });
  assert.equal(await service.isEnabled('other-user', 'sonnet'), true, 'choices are per owner');

  assert.equal(await service.isEnabled('owner', 'opus'), false, 'unsupported members are never enabled');
  assert.equal((await service.get('owner', 'opus')).supported, false);
  await assert.rejects(service.set('owner', 'opus', true), /self_effort_unsupported_member/);
  assert.equal((await service.set('owner', 'opus', false)).enabled, false);
});

test('F262 Phase C: the Redis preference has no expiry and is bound to its owner and member', async () => {
  const calls = [];
  const raw = new Map();
  const redis = {
    get: async (key) => raw.get(key) ?? null,
    set: async (...args) => {
      calls.push(args);
      raw.set(args[0], args[1]);
    },
  };
  const store = new SelfEffortSettingsStore(redis);
  assert.equal(await store.get('owner', 'sonnet'), undefined);
  await store.set('owner', 'sonnet', false);
  assert.equal(calls[0].length, 2, 'SET carries no EX/PX/TTL argument');
  assert.equal(await store.get('owner', 'sonnet'), false);
  raw.set(selfEffortPreferenceKey('owner', 'opus'), raw.get(selfEffortPreferenceKey('owner', 'sonnet')));
  await assert.rejects(store.get('owner', 'opus'), /self_effort_preference_scope/);
});

async function fixture(t) {
  const store = memoryStore();
  const service = new SelfEffortSettingsService({ store, isSupported: (catId) => catId === 'sonnet' });
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookiePlugin);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'owner' });
  await app.register(selfEffortSettingsRoutes, service);
  const session = await app.inject({ method: 'GET', url: '/api/session', remoteAddress: '127.0.0.1' });
  const headers = { cookie: session.headers['set-cookie'].split(';', 1)[0], 'x-csrf-token': session.json().csrfToken };
  const call = (method, url, h = headers, payload) =>
    app.inject({ method, url, remoteAddress: '127.0.0.1', headers: h, ...(payload ? { payload } : {}) });
  return { app, store, headers, call };
}

test('F262 Phase C: only the local owner session reads the switch; unknown members are 404', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('GET', '/api/cats/sonnet/self-effort', {})).statusCode, 401);
  assert.equal((await f.call('GET', '/api/cats/sonnet/self-effort', { 'x-cat-cafe-user': 'owner' })).statusCode, 401);
  const ok = await f.call('GET', '/api/cats/sonnet/self-effort');
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { catId: 'sonnet', supported: true, enabled: true });
  assert.equal((await f.call('GET', '/api/cats/no-such-cat/self-effort')).statusCode, 404);
});

test('F262 Phase C: writes need owner session + CSRF + exactly {enabled:boolean}; unsupported members cannot be enabled', async (t) => {
  const f = await fixture(t);
  const put = (headers, payload = { enabled: false }) =>
    f.call('PUT', '/api/cats/sonnet/self-effort', headers, payload);
  assert.equal((await put({ 'x-cat-cafe-user': 'owner' })).statusCode, 401);
  assert.equal((await put({ cookie: f.headers.cookie })).statusCode, 403);
  assert.equal((await put(f.headers, { enabled: 'yes' })).statusCode, 400);
  assert.equal((await put(f.headers, { enabled: false, effort: 'max' })).statusCode, 400);
  assert.equal(f.store.values.size, 0, 'nothing was written by a rejected request');

  const off = await put(f.headers, { enabled: false });
  assert.equal(off.statusCode, 200);
  assert.deepEqual(off.json(), { catId: 'sonnet', supported: true, enabled: false });
  assert.equal(f.store.values.get('owner:sonnet'), false);

  const unsupported = await f.call('PUT', '/api/cats/opus/self-effort', f.headers, { enabled: true });
  assert.equal(unsupported.statusCode, 409);
  assert.equal(
    (await f.call('PUT', '/api/cats/no-such-cat/self-effort', f.headers, { enabled: true })).statusCode,
    404,
  );
});
