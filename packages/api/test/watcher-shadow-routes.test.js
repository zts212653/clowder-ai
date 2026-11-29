import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { watcherPanelToolPolicy } from '../dist/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { beforeWatcherShadowEffect } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-effect.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { watcherShadowRoutes } from '../dist/routes/watcher-shadow.js';
import { registerWatcherShadowBoundary } from '../dist/routes/watcher-shadow-boundary.js';
import { watcherWorld } from './helpers/watcher-world.js';

const USER = 'watcher-owner';
process.env.DEFAULT_OWNER_USER_ID = USER;
const headers = { host: 'localhost:3171', origin: 'http://localhost:3171', 'x-fixture-session': USER };
const routes = [
  'watcher-nudge',
  'remember',
  'propose-profile-update',
  'propose-taste',
  'memory-matters/write',
  'suggestions',
  'suggestion-receipts',
  'desk-deliveries',
];

async function fixture() {
  const w = await watcherWorld();
  const store = new MemoryWatcherShadowStore(),
    study = new WatcherShadowStudy(store);
  const app = Fastify();
  let writes = 0,
    stops = 0;
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  registerWatcherShadowBoundary(app, {
    capture: (auth, channel, route, payload) =>
      study.capture(auth.userId, auth.threadId, {
        roundId: 'round',
        invocationId: auth.invocationId,
        memberCatId: auth.catId,
        guidanceDigest: 'digest',
        channel,
        route,
        payload,
        material: { original: 'cutoff' },
      }),
    stop: () => {
      stops++;
    },
  });
  await app.register(watcherShadowRoutes, { study, ...w });
  await app.register(async (scope) => {
    registerCallbackAuthHook(scope, w.registry);
    for (const route of routes)
      scope.post(`/api/callbacks/${route}`, async () => {
        await beforeWatcherShadowEffect();
        writes++;
        return { written: true };
      });
  });
  async function auth(threadId, policy = watcherPanelToolPolicy()) {
    const a = await w.registry.create(USER, 'codex', threadId, 'parent', undefined, policy ?? undefined);
    return { 'x-invocation-id': a.invocationId, 'x-callback-token': a.callbackToken };
  }
  return { ...w, app, store, study, auth, writes: () => writes, stops: () => stops };
}

test('owner settings toggle is independent, persistent and rejects cat credentials and foreign origins', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject('/api/watcher/shadow-study')).statusCode, 401);
    const url = '/api/watcher/shadow-study';
    assert.equal((await f.app.inject({ url, headers: { ...headers, 'x-callback-token': 'cat' } })).statusCode, 403);
    assert.equal(
      (
        await f.app.inject({
          method: 'PUT',
          url,
          headers: { ...headers, origin: 'https://foreign.invalid' },
          payload: { expectedRevision: 0, enabled: true },
        })
      ).statusCode,
      403,
    );
    const start = await f.app.inject({ method: 'PUT', url, headers, payload: { expectedRevision: 0, enabled: true } });
    assert.equal(start.statusCode, 200, start.body);
    const initial = start.json().study;
    const assignment = Object.values(initial.assignments)[0];
    await f.study.capture(USER, assignment.threadId, {
      roundId: 'r',
      invocationId: 'i',
      memberCatId: 'codex',
      guidanceDigest: 'd',
      channel: 'nudge',
      route: 'watcher-nudge',
      payload: { original: 'background intent' },
      material: {},
    });
    const captured = await f.store.read(USER);
    const off = await f.app.inject({
      method: 'PUT',
      url,
      headers,
      payload: { expectedRevision: initial.revision, enabled: false },
    });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json().study.enabled, false);
    assert.deepEqual(off.json().study.assignments, captured.assignments);
    assert.equal(off.json().study.seed, initial.seed);
    assert.equal(
      (
        await f.app.inject({
          method: 'PUT',
          url,
          headers,
          payload: { expectedRevision: initial.revision, enabled: true },
        })
      ).statusCode,
      409,
    );
  } finally {
    await f.app.close();
  }
});

test('all four outlet families and remember approval aliases are sealed AFTER auth and BEFORE any writer', async () => {
  const f = await fixture();
  try {
    const qs = Array.from({ length: 80 }, (_, i) => ({ threadId: `t${i}`, stratum: 'short', preWorkRounds: 0 }));
    const state = await f.study.start(USER, qs, { seed: 'locked', exemptions: [], commandThreadIds: [] });
    const held = Object.values(state.assignments).filter((x) => x.group === 'shadow');
    assert.ok(held.length >= routes.length);
    const normal = Object.values(state.assignments).find((x) => x.group === 'normal');
    for (const [i, route] of routes.entries()) {
      const url = `/api/callbacks/${route}`;
      const auth = await f.auth(held[i].threadId);
      const denied = await f.app.inject({
        method: 'POST',
        url,
        headers: { ...auth, 'x-callback-token': 'wrong' },
        payload: { intent: route },
      });
      assert.equal(denied.statusCode, 401);
      assert.equal((await f.store.read(USER)).assignments[held[i].threadId].first, undefined);
      const sealed = await f.app.inject({
        method: 'POST',
        url,
        headers: auth,
        payload: { intent: route, callbackToken: 'redacted-legacy' },
      });
      assert.equal(sealed.statusCode, 200, sealed.body);
      assert.equal(sealed.json().sealed, true);
      assert.equal(sealed.json().performed, false);
      const c = await f.store.readCase(USER, sealed.json().caseId);
      assert.equal(c.payload.callbackToken, undefined);
      assert.equal(c.payload.intent, route);
    }
    assert.equal(f.writes(), 0);
    assert.equal(f.stops(), routes.length);
    const active = await f.auth(normal.threadId);
    const normalWrite = await f.app.inject({
      method: 'POST',
      url: '/api/callbacks/suggestions',
      headers: active,
      payload: { original: 'normal' },
    });
    assert.equal(normalWrite.json().written, true);
    assert.equal(f.writes(), 1);
    const before = await f.store.read(USER);
    await f.study.toggle(USER, before.controlRevision, false);
    const restored = await f.app.inject({
      method: 'POST',
      url: '/api/callbacks/remember',
      headers: await f.auth(held[0].threadId),
      payload: { original: 'restored' },
    });
    assert.equal(restored.json().written, true);
    assert.equal(f.writes(), 2);
    assert.deepEqual((await f.store.read(USER)).assignments, before.assignments);
    // An ordinary member is not an experiment subject, even in a held thread.
    const now = await f.store.read(USER);
    await f.study.toggle(USER, now.controlRevision, true);
    const ordinary = await f.app.inject({
      method: 'POST',
      url: '/api/callbacks/remember',
      headers: await f.auth(held[0].threadId, null),
      payload: { original: 'ordinary' },
    });
    assert.equal(ordinary.statusCode, 200);
    assert.equal(ordinary.json().written, true);
    assert.equal(f.writes(), 3);
  } finally {
    await f.app.close();
  }
});
