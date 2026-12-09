import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { tastePluginBrowserRoutes } from '../dist/routes/memory/taste-browser-plugin-routes.js';

test('Taste Observatory only dispatches direct owner reads and keeps its disabled endpoint', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = 'owner';
  const calls = [];
  let enabled = true;
  const snapshot = {
    entries: [],
    constellations: [],
    coverage: { scope: 'verified_invocations_and_owner_threads', totalUnverified: 0, sharedUnknownPolicy: 'excluded' },
  };
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  await app.register(tastePluginBrowserRoutes, {
    ownerUserId: owner,
    provider: {
      async attempt(command, actor) {
        calls.push([command, actor.userId, actor.ownerAuthProvenance, actor.memoryPrivateOwnerAccess]);
        await actor.assertCurrent();
        return enabled
          ? { status: 'returned', value: snapshot }
          : { status: 'failed', effect: 'not_started', error: new Error('disabled') };
      },
    },
  });
  const url = '/api/memory/taste/observatory';
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { 'x-fixture-session': 'foreign' } })).statusCode, 401);
  const headers = { 'x-fixture-session': owner };
  assert.equal((await app.inject({ url, headers, remoteAddress: '192.0.2.44' })).statusCode, 401);
  assert.deepEqual(calls, []);
  assert.deepEqual((await app.inject({ url, headers })).json(), snapshot);
  assert.deepEqual(calls, [[{ operation: 'taste.observatory', input: {} }, owner, 'strict', true]]);
  enabled = false;
  assert.equal((await app.inject({ url, headers })).statusCode, 503);
});

test('Taste browser carries exact local/private and remote/public scopes and keeps stopped routes mounted', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = 'owner';
  const calls = [];
  const entry = '/api/memory/taste/taste-' + '1'.repeat(24);
  const revision = 'sha256:' + 'a'.repeat(64);
  const headers = { 'x-fixture-session': owner };
  const snapshot = {
    readStatus: 'ready',
    publicationStatus: 'not_published',
    entries: [],
    coverage: null,
    dimensionHints: null,
  };
  let stopped = false;
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  await app.register(tastePluginBrowserRoutes, {
    ownerUserId: owner,
    provider: {
      async attempt(command, actor) {
        await actor.assertCurrent();
        calls.push([command, actor.userId, actor.ownerAuthProvenance, actor.memoryPrivateOwnerAccess]);
        if (stopped) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        return {
          status: 'returned',
          value: command.operation === 'taste.view.list' ? snapshot : { status: 404, error: 'Unavailable' },
        };
      },
    },
  });
  assert.equal((await app.inject('/api/memory/taste')).statusCode, 401);
  assert.equal(
    (await app.inject({ url: '/api/memory/taste', headers: { 'x-fixture-session': 'foreign' } })).statusCode,
    403,
  );
  assert.equal((await app.inject({ url: entry + '/source', headers })).statusCode, 400);
  assert.equal((await app.inject({ url: entry + '?revision=invalid', headers })).statusCode, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual((await app.inject({ url: '/api/memory/taste', headers })).json(), snapshot);
  assert.deepEqual(
    (await app.inject({ url: '/api/memory/taste', headers, remoteAddress: '192.0.2.44' })).json(),
    snapshot,
  );
  assert.deepEqual(calls.slice(0, 2), [
    [{ operation: 'taste.view.list', input: {} }, owner, 'strict', true],
    [{ operation: 'taste.view.list', input: {} }, owner, 'compatibility_fallback', false],
  ]);
  const source = await app.inject({ url: entry + '/source?revision=' + revision, headers });
  assert.equal(source.statusCode, 404);
  assert.deepEqual(calls.at(-1)?.[0], {
    operation: 'taste.view.source',
    input: { memoryId: 'taste-' + '1'.repeat(24), revision },
  });
  stopped = true;
  for (const url of ['/api/memory/taste', entry, entry + '/source?revision=' + revision]) {
    assert.equal((await app.inject({ url, headers })).statusCode, 503);
  }
});
