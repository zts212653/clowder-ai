/** Owner maintenance samples from the mounted routes and bounded Plugin DTOs. */
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { libraryReadProvider } from '../.tmp/integration-tests/routes/memory/library-read-provider.mjs';
import { memoryPageReadRoutes } from '../.tmp/integration-tests/routes/memory-page-read.mjs';

const app = Fastify();
const owner = 'owner';
app.addHook('preHandler', async (request) => {
  request.sessionUserId = request.headers['x-test-session'] as string | undefined;
});
await app.register(memoryPageReadRoutes, {
  ownerUserId: owner,
  readLibrary: libraryReadProvider(
    {
      async attempt(command, caller) {
        assert.equal(caller.userId, owner);
        await caller.assertCurrent();
        if (command.operation === 'library.feed') {
          return { status: 'returned', value: { pending: [], processed: [] } };
        }
        assert.equal(command.operation, 'library.page_overview');
        return {
          status: 'returned',
          value: {
            collections: [
              {
                id: 'project:cat-cafe',
                name: '项目资料',
                kind: 'project',
                visibility: 'internal',
                status: 'active',
                readStatus: 'ready',
                docCount: 1,
                lastDocumentUpdatedAt: '2026-10-05',
              },
            ],
            defaultTargetCollectionId: 'project:cat-cafe',
          },
        };
      },
    },
    owner,
  ),
  provider: {
    async attempt(command, caller) {
      assert.equal(command.operation, 'f163.maintenance');
      await caller.assertCurrent();
      const checks = ['constitutional', 'contradictions', 'overdue', 'unverified', 'stale', 'orphan'].map((key) => ({
        key,
        label: key,
        count: key === 'unverified' ? 1 : 0,
      }));
      return { status: 'returned', value: { checks, pendingChecks: 1, passedChecks: 5, generatedAt: '2026-10-05' } };
    },
  },
});
try {
  const samples: Record<string, { status: number; body: unknown }> = {};
  for (const url of [
    '/api/plugins/official.memory/maintenance',
    '/api/plugins/official.memory/catalog',
    '/api/plugins/official.memory/library-feed',
  ]) {
    const response = await app.inject({
      url,
      remoteAddress: '192.0.2.2',
      headers: { 'x-test-session': 'owner' },
    });
    assert.equal(response.statusCode, 200);
    samples[url] = { status: response.statusCode, body: response.json() };
    for (const session of [undefined, 'other']) {
      const denied = await app.inject({
        url,
        remoteAddress: '192.0.2.2',
        headers: session ? { 'x-test-session': session } : {},
      });
      assert.equal(denied.statusCode, session ? 403 : 401);
    }
  }
  console.log(`F321_SETTINGS_JSON=${JSON.stringify(samples)}`);
} finally {
  await app.close();
}
