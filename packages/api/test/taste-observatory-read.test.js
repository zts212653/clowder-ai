import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import Fastify from 'fastify';
import { tastePluginBrowserRoutes } from '../../../../integrations/test/api/routes/memory/taste-browser-plugin-routes.mjs';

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
  const url = '/api/plugins/official.memory/taste/observatory';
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
  const warnings = [];
  const app = Fastify({
    logger: {
      level: 'warn',
      stream: new Writable({
        write(chunk, _encoding, done) {
          warnings.push(JSON.parse(chunk.toString()));
          done();
        },
      }),
    },
  });
  t.after(() => app.close());
  const owner = 'owner';
  const calls = [];
  const entry = '/api/plugins/official.memory/taste/taste-' + '1'.repeat(24);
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
  let invalid = false;
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  await app.register(tastePluginBrowserRoutes, {
    ownerUserId: owner,
    provider: {
      async attempt(command, actor) {
        await actor.assertCurrent();
        calls.push([command, actor.userId, actor.ownerAuthProvenance, actor.memoryPrivateOwnerAccess]);
        if (stopped)
          return { status: 'failed', effect: 'not_started', error: new Error('disabled: /private/provider/path') };
        if (invalid) return { status: 'returned', value: { readStatus: '/private/provider/path' } };
        return {
          status: 'returned',
          value: command.operation === 'taste.view.list' ? snapshot : { status: 404, error: 'Unavailable' },
        };
      },
    },
  });
  assert.equal((await app.inject('/api/plugins/official.memory/taste')).statusCode, 401);
  assert.equal(
    (await app.inject({ url: '/api/plugins/official.memory/taste', headers: { 'x-fixture-session': 'foreign' } })).statusCode,
    403,
  );
  assert.equal((await app.inject({ url: entry + '/source', headers })).statusCode, 400);
  assert.equal((await app.inject({ url: entry + '?revision=invalid', headers })).statusCode, 400);
  assert.deepEqual(calls, []);
  const local = await app.inject({ url: '/api/plugins/official.memory/taste', headers });
  assert.equal(local.statusCode, 200);
  assert.deepEqual(local.json(), snapshot);
  assert.deepEqual(
    (await app.inject({ url: '/api/plugins/official.memory/taste', headers, remoteAddress: '192.0.2.44' })).json(),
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
  for (const url of ['/api/plugins/official.memory/taste', entry, entry + '/source?revision=' + revision]) {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { error: 'Taste source unavailable' });
  }
  stopped = false;
  invalid = true;
  const malformed = await app.inject({ url: '/api/plugins/official.memory/taste', headers });
  assert.equal(malformed.statusCode, 503);
  assert.deepEqual(malformed.json(), { error: 'Taste source unavailable' });
  assert.deepEqual(
    warnings.map(({ operation }) => operation),
    ['taste.view.list', 'taste.view.detail', 'taste.view.source', 'taste.view.list'],
  );
  assert.equal(warnings[0].effect, 'not_started');
  assert.equal(warnings[0].errorSummary, 'disabled: /private/provider/path');
  assert.ok(warnings[3].issues.includes('invalid_type'));
});
