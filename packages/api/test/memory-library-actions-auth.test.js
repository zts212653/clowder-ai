import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { libraryRoutes } from '../.tmp/integration-tests/routes/library.mjs';
import { knowledgePluginRoutes } from '../.tmp/integration-tests/routes/memory/knowledge-plugin-routes.mjs';
import { libraryReadProvider } from '../.tmp/integration-tests/routes/memory/library-read-provider.mjs';
import { memoryPageReadRoutes } from '../.tmp/integration-tests/routes/memory-page-read.mjs';

test('owner writes cannot target or mutate private collections outside the read principal', async () => {
  const app = Fastify();
  let transitions = 0;
  app.addHook('onRequest', async (req) => {
    req.sessionUserId = 'owner';
  });
  const observed = [];
  await app.register(knowledgePluginRoutes, {
    ownerUserId: 'owner',
    run: libraryReadProvider(
      {
        async attempt(command, caller) {
          assert.equal(caller.userId, 'owner');
          observed.push(caller.ownerAuthProvenance);
          await caller.assertCurrent();
          if (command.input.markerId !== 'mine' || caller.ownerAuthProvenance !== 'strict') {
            return { status: 'returned', value: { status: 404, error: 'Candidate or target unavailable' } };
          }
          transitions++;
          return { status: 'returned', value: { ok: true } };
        },
      },
      'owner',
    ),
  });
  try {
    for (const markerId of ['mine', 'other', 'orphan']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/plugins/official.memory/knowledge/reject',
        payload: { markerId },
        headers: { 'x-forwarded-for': '10.0.0.2' },
      });
      assert.equal(res.statusCode, 404, markerId);
    }
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/plugins/official.memory/knowledge/reject',
          payload: { markerId: 'other' },
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/plugins/official.memory/knowledge/approve',
          payload: { markerId: 'public', targetCollectionId: 'domain:other' },
        })
      ).statusCode,
      404,
    );
    assert.equal(transitions, 0);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/plugins/official.memory/knowledge/reject',
          payload: { markerId: 'mine' },
        })
      ).statusCode,
      200,
    );
    assert.equal(transitions, 1);
  } finally {
    await app.close();
  }
});

test('configured library writers require the owner session before touching stores or the filesystem', async () => {
  const app = Fastify();
  let transitions = 0;
  app.addHook('onRequest', async (req) => {
    req.sessionUserId = req.headers['x-test-session'];
  });
  await app.register(knowledgePluginRoutes, {
    ownerUserId: 'owner',
    run: libraryReadProvider(
      {
        async attempt(command, caller) {
          assert.equal(caller.userId, 'owner');
          assert.equal(command.operation, 'knowledge.reject');
          transitions++;
          return { status: 'returned', value: { ok: true } };
        },
      },
      'owner',
    ),
  });
  await app.register(libraryRoutes, {
    privateOwnerUserId: 'owner',
    libraryWriteProvider: { attempt: async () => assert.fail('Unauthenticated Library request reached the provider') },
  });
  await app.ready();
  try {
    for (const url of [
      '/api/plugins/official.memory/knowledge/approve',
      '/api/plugins/official.memory/knowledge/reject',
      '/api/plugins/official.memory/knowledge/undo',
      '/api/plugins/official.memory/library/register',
      '/api/plugins/official.memory/library/bind-dry-run',
      '/api/plugins/official.memory/library/domain:x/rebuild',
    ]) {
      const payload = { markerId: 'm1', root: '/do-not-scan', id: 'domain:x' };
      assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 401, url);
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url,
            payload,
            headers: { 'x-cat-cafe-user': 'owner', origin: 'http://localhost:3003' },
          })
        ).statusCode,
        401,
        url,
      );
      assert.equal(
        (await app.inject({ method: 'POST', url, payload, headers: { 'x-test-session': 'other' } })).statusCode,
        403,
        url,
      );
    }
    assert.equal(transitions, 0);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/plugins/official.memory/library/register',
          payload: {},
          headers: {
            'x-test-session': 'owner',
            'x-forwarded-for': '10.0.0.2',
          },
        })
      ).statusCode,
      403,
    );
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/plugins/official.memory/knowledge/reject',
      payload: { markerId: 'm1' },
      headers: { 'x-test-session': 'owner' },
    });
    assert.equal(rejected.statusCode, 200);
    assert.equal(transitions, 1);
  } finally {
    await app.close();
  }
});

test('candidate confirmation forwards the plugin public projection without adding raw sources', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = 'owner';
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    readLibrary: libraryReadProvider(
      {
        async attempt(command, caller) {
          assert.equal(command.operation, 'library.feed');
          assert.equal(caller.ownerAuthProvenance, 'strict');
          return {
            status: 'returned',
            value: {
              pending: [
                {
                  id: 'visible',
                  content: '内容',
                  createdAt: '2026-10-03',
                  kind: 'lesson',
                  sourceCollectionId: 'domain:mine',
                  sourceVisibility: 'private',
                  collectionName: '我的资料',
                  state: '待审',
                  pending: true,
                  settled: false,
                },
              ],
              processed: [],
            },
          };
        },
      },
      'owner',
    ),
  });
  const response = await app.inject('/api/plugins/official.memory/library-feed');
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0].sourceCollectionId, 'domain:mine');
  assert.equal(result.pending[0].sourceVisibility, 'private');
  assert.doesNotMatch(response.body, /secret\/root|raw source ref/);
});
