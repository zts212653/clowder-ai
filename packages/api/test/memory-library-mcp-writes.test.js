import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { libraryRoutes } from '../../../../integrations/test/api/routes/library.mjs';
import { libraryReadProvider } from '../../../../integrations/test/api/routes/memory/library-read-provider.mjs';

test('real MCP lifecycle writers reach owner-configured library routes without browser cookies', async () => {
  const content = '/fixture-library/source';
  let manifest;
  const provider = {
    async attempt(request, caller) {
      assert.equal(caller.userId, 'owner');
      assert.equal(caller.ownerAuthProvenance, 'strict');
      if (request.operation === 'library.catalog') {
        return { status: 'returned', value: { collections: [{ manifest, overview: null, health: null }] } };
      }
      if (request.operation === 'library.register') {
        manifest = { ...request.input, ownerUserId: caller.userId, status: 'registered' };
        return { status: 'returned', value: { manifest } };
      }
      assert.equal(request.operation, 'library.rebuild');
      assert.equal(request.input.collectionId, manifest.id);
      manifest = { ...manifest, status: 'active' };
      return { status: 'returned', value: { indexed: 1, skipped: 0, blocked: false, secretFindings: [] } };
    },
  };
  const app = Fastify();
  const previous = { api: process.env.CAT_CAFE_API_URL, user: process.env.CAT_CAFE_USER_ID };
  try {
    await app.register(libraryRoutes, {
      readLibrary: libraryReadProvider(provider, 'owner'),
      libraryWriteProvider: provider,
      privateOwnerUserId: 'owner',
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.CAT_CAFE_API_URL = app.listeningOrigin;
    process.env.CAT_CAFE_USER_ID = 'owner';
    const tools = await import('../../../../integrations/test/mcp-server/tools/library-lifecycle-tools.mjs');
    // Creating a collection moved to the owner library page (2026-11-10); register it through the same route here.
    const registered = await fetch(`${app.listeningOrigin}/api/plugins/official.memory/library/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cat-cafe-user': 'owner' },
      body: JSON.stringify({
        id: 'domain:mcp-test',
        kind: 'domain',
        name: 'mcp-test',
        displayName: 'MCP test',
        root: content,
        sensitivity: 'private',
      }),
    });
    assert.equal(registered.status, 200, await registered.text());
    assert.equal(manifest.ownerUserId, 'owner');
    const listed = await tools.handleLibraryList({});
    assert.match(listed.content[0].text, /domain:mcp-test/);
    const rebuilt = await tools.handleLibraryRebuild({ collectionId: 'domain:mcp-test' });
    assert.notEqual(rebuilt.isError, true, JSON.stringify(rebuilt));
    assert.equal(manifest.status, 'active');
    // Archive (2026-11-09) and create/dry-run (2026-11-10) live on the owner page; their routes are covered by library-lifecycle-routes.
    for (const retired of ['handleLibraryArchive', 'handleLibraryCreate', 'handleLibraryDryRun']) {
      assert.equal(retired in tools, false);
    }
  } finally {
    for (const [key, value] of [
      ['CAT_CAFE_API_URL', previous.api],
      ['CAT_CAFE_USER_ID', previous.user],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await app.close();
  }
});

test('library local writer accepts only direct owner principals; browser headers and proxies cannot impersonate them', async () => {
  const app = Fastify();
  app.addHook('onRequest', async (req) => {
    req.sessionUserId = req.headers['x-test-session'];
  });
  await app.register(libraryRoutes, {
    privateOwnerUserId: 'owner',
    libraryWriteProvider: {
      async attempt(_request, caller) {
        assert.equal(caller.userId, 'owner');
        assert.equal(caller.ownerAuthProvenance, 'strict');
        return { status: 'returned', value: { status: 404, error: 'Collection unavailable' } };
      },
    },
  });
  try {
    for (const action of ['rebuild', 'archive', 'unarchive']) {
      const url = `/api/plugins/official.memory/library/domain:missing/${action}`;
      const inject = (headers = {}, remoteAddress = '127.0.0.1') =>
        app.inject({ method: 'POST', url, headers, remoteAddress });
      assert.equal((await inject()).statusCode, 401);
      assert.equal((await inject({ 'x-cat-cafe-user': 'owner' })).statusCode, 404, action);
      assert.equal((await inject({ 'x-cat-cafe-user': 'other' })).statusCode, 403);
      assert.equal((await inject({ 'x-cat-cafe-user': 'owner', origin: 'http://localhost:3003' })).statusCode, 401);
      assert.equal((await inject({ 'x-test-session': 'owner', origin: 'http://localhost:3003' })).statusCode, 404);
      for (const headers of [
        { 'x-cat-cafe-user': 'owner', 'x-forwarded-for': '10.0.0.2' },
        { 'x-test-session': 'owner', forwarded: 'for=10.0.0.2' },
      ])
        assert.equal((await inject(headers)).statusCode, 403);
      assert.equal((await inject({ 'x-test-session': 'owner' }, '192.168.1.10')).statusCode, 403);
    }
  } finally {
    await app.close();
  }
});
