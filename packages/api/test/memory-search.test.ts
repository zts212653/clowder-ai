import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import Fastify from 'fastify';
import { libraryReadProvider } from '../.tmp/integration-tests/routes/memory/library-read-provider.mjs';
import { memoryPageReadRoutes } from '../.tmp/integration-tests/routes/memory-page-read.mjs';
import type { MemorySearchSources } from '../.tmp/integration-tests/routes/memory-search-types.mjs';

const owner = 'owner';
const headers = { 'x-test-session': owner };
const document = { kind: 'document', collection: 'project:visible', anchor: 'D1' } as const;

async function setup(t: TestContext) {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  const calls: unknown[] = [];
  const modes = { documents: true, taste: true, detail: true };
  const readLibrary = libraryReadProvider(
    {
      async attempt(command, caller) {
        assert.equal(caller.userId, owner);
        assert.deepEqual(command, {
          operation: 'library.search_document',
          input: { collection: document.collection, anchor: document.anchor },
        });
        await caller.assertCurrent();
        return {
          status: 'returned',
          value: modes.detail
            ? { title: '搜索设计规范', content: '真实文档原文。', truncated: false }
            : { status: 404, error: 'Unavailable' },
        };
      },
    },
    owner,
  );
  const searchSources = {
    readLibrary,
    pageDocumentsProvider: {
      async attempt(command, caller, signal) {
        assert.equal(command.operation, 'library.page_search_documents');
        assert.equal(signal instanceof AbortSignal, true);
        await caller.assertCurrent();
        calls.push([command, caller.userId, caller.memoryPrivateOwnerAccess, caller.ownerAuthProvenance]);
        return modes.documents
          ? {
              status: 'returned',
              value: {
                type: 'documents',
                status: 'ready',
                hasMore: false,
                degraded: false,
                results: [
                  {
                    id: 'project:visible:D1',
                    title: '搜索设计规范',
                    snippet: '文档摘要',
                    displayType: '设计规范',
                    authority: 'observed',
                    updatedAt: '2026-09-25',
                    destination: document,
                    graph: { anchor: 'D1', collection: 'project:visible' },
                  },
                ],
              },
            }
          : { status: 'failed', effect: 'not_started', error: new Error('disabled') };
      },
    },
    tasteBrowse: {
      async search(userId, privateAccess, input, scope) {
        assert.ok(scope.signal instanceof AbortSignal);
        calls.push(['taste.search', userId, privateAccess, input]);
        if (!modes.taste) throw new Error('memory_unavailable');
        const rows = [
          {
            id: 'approved',
            title: '搜索设计',
            snippet: '先看真实界面',
            displayType: '品味',
            authority: null,
            updatedAt: null,
            destination: null,
            graph: null,
          },
        ];
        if (privateAccess) rows.push({ ...rows[0]!, id: 'private', title: '搜索私有记忆' });
        return { type: 'memory', status: 'ready', results: rows, hasMore: false };
      },
    },
    messageSearchService: {
      async search(_input, principal) {
        assert.equal(principal.userId, owner);
        return {
          results: [
            {
              threadId: 'own',
              messageId: 'message',
              threadTitle: '搜索讨论',
              snippet: { text: '搜索原话' },
              contentRevision: 'revision',
              timestamp: 1,
            },
          ],
          meta: { partial: true, hasMore: false, degraded: false },
        } as Awaited<ReturnType<NonNullable<MemorySearchSources['messageSearchService']>['search']>>;
      },
    },
  } satisfies MemorySearchSources;
  await app.register(memoryPageReadRoutes, { ownerUserId: owner, searchSources });
  return {
    app,
    calls,
    modes,
    get: (query = '?q=搜索') => app.inject({ url: '/api/plugins/official.memory/search' + query, headers }),
  };
}

test('requires session owner and rejects malformed or authority-granting query filters before dispatch', async (t) => {
  const f = await setup(t);
  for (const [requestHeaders, status] of [
    [{}, 401],
    [{ 'x-cat-cafe-user': owner }, 401],
    [{ 'x-test-session': 'foreign' }, 403],
  ] as const) {
    assert.equal(
      (await f.app.inject({ url: '/api/plugins/official.memory/search?q=搜索', headers: requestHeaders })).statusCode,
      status,
    );
  }
  for (const query of [
    '?q=',
    '?q=搜索&type=private',
    '?q=搜索&collections=domain:foreign',
    '?q=搜索&depth=other',
    '?q=搜索&limit=999',
  ])
    assert.equal((await f.get(query)).statusCode, 400);
  assert.deepEqual(f.calls, []);
});

test('combines Taste, documents and canonical message results with separate coverage', async (t) => {
  const f = await setup(t);
  const response = await f.get();
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(
    body.groups.map((group: { type: string }) => group.type),
    ['memory', 'documents', 'conversations'],
  );
  assert.equal(body.groups[0].results.length, 2);
  assert.equal(body.groups[0].results[0].displayType, '品味');
  assert.equal(body.groups[1].results[0].displayType, '设计规范');
  assert.equal(body.groups[1].results[0].authority, 'observed');
  assert.deepEqual(body.groups[1].results[0].destination, document);
  assert.equal(body.groups[2].status, 'partial');
  assert.equal(body.groups[2].results[0].destination.messageId, 'message');
});

test('forwards exact document options and binds private access to local owner requests', async (t) => {
  const f = await setup(t);
  const query = '?q=搜索&type=documents&depth=raw&limit=20';
  assert.equal((await f.get(query)).statusCode, 200);
  const remote = await f.app.inject({
    url: '/api/plugins/official.memory/search' + query,
    headers,
    remoteAddress: '192.0.2.2',
  });
  assert.equal(remote.statusCode, 200);
  const command = { operation: 'library.page_search_documents', input: { q: '搜索', depth: 'raw', limit: 20 } };
  assert.deepEqual(f.calls, [
    [command, owner, true, 'strict'],
    [command, owner, false, 'compatibility_fallback'],
  ]);
  const taste = await f.app.inject({
    url: '/api/plugins/official.memory/search?q=搜索&type=memory',
    headers,
    remoteAddress: '192.0.2.2',
  });
  assert.equal(taste.statusCode, 200);
  assert.equal(taste.json().groups[0].results.length, 1);
  assert.doesNotMatch(taste.body, /私有记忆/);
});

test('unavailable readers preserve mixed results without fabricating an empty result', async (t) => {
  const f = await setup(t);
  f.modes.taste = false;
  const mixed = (await f.get()).json();
  assert.equal(mixed.readStatus, 'partial');
  assert.deepEqual(mixed.groups[0], { type: 'memory', status: 'unavailable', hasMore: false, results: [] });
  assert.equal(mixed.groups[1].status, 'ready');
  assert.equal(mixed.groups[2].status, 'partial');
  f.modes.documents = false;
  const unavail = (await f.get('?q=搜索&type=documents')).json();
  assert.equal(unavail.readStatus, 'unavailable');
  assert.deepEqual(unavail.groups[0].results, []);
  const remote = await f.app.inject({
    url: '/api/plugins/official.memory/search?q=搜索&type=documents',
    headers,
    remoteAddress: '192.0.2.2',
  });
  assert.equal(remote.json().readStatus, 'unavailable');
});

test('document destinations are revalidated by the plugin at the exact requested coordinates', async (t) => {
  const f = await setup(t);
  const url = '/api/plugins/official.memory/search/document?collection=project%3Avisible&anchor=D1';
  assert.equal((await f.app.inject({ url })).statusCode, 401);
  const detail = await f.app.inject({ url, headers });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().content, '真实文档原文。');
  f.modes.detail = false;
  assert.equal((await f.app.inject({ url, headers })).statusCode, 404);
});
