import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { RedisTurnExecutionStore } from '../dist/domains/cats/services/stores/redis/RedisTurnExecutionStore.js';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import { watcherRoutes } from '../dist/routes/watcher.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const fixture = ownedRedisFixture('f335-daily-arrays');
const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'default-user';
const at = Date.parse('2026-11-26T14:00:00Z');

for (const partialFields of [[], ['cacheReadTokens']]) {
  test(`Redis round-trip preserves daily completeness for ${JSON.stringify(partialFields)}`, async () => {
    const client = fixture.client(`fields-${partialFields.length}:`);
    await client.connect();
    const turns = new RedisTurnExecutionStore(client);
    const threads = new ThreadStore();
    const thread = await threads.create(owner);
    const invocationId = `usage-${partialFields.length}`;
    await turns.createRunning({
      invocationId,
      parentInvocationId: 'source',
      threadId: thread.id,
      userId: owner,
      catId: 'codex',
      executionKind: 'watcher',
      startedAt: at,
    });
    const usage = { reportedAt: at, inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, partialFields };
    await turns.recordWatcherModelAttempt(invocationId, 'first', at, usage);
    // A second observation re-encodes the first through the actual Redis Lua writer.
    await turns.recordWatcherModelAttempt(invocationId, 'second', at + 1, {
      ...usage,
      reportedAt: at + 1,
      inputTokens: 200,
      outputTokens: 20,
      cacheReadTokens: 160,
    });
    await turns.recordWatcherModelAttempt(invocationId, 'first', at, usage);
    await turns.transitionTerminal(invocationId, { status: 'succeeded', endedAt: at + 2 });
    await turns.markResponseSettled(invocationId, { kind: 'no_response', reason: 'tool_only', settledAt: at + 3 });

    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      request.sessionUserId = owner;
    });
    await app.register(watcherRoutes, {
      turnExecutionStore: turns,
      threadStore: threads,
      configStore: new MemoryConciergeConfigStore(),
      labelStore: { list: async () => [] },
      capability: () => ({ supported: false, reason: 'no provider in test' }),
    });
    try {
      const response = await app.inject({
        url: '/api/watcher/daily?day=2026-11-26&timezone=America%2FLos_Angeles',
        headers: { host: 'localhost', origin: 'http://localhost:3171' },
      });
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json();
      assert.equal(page.hasMore, false);
      assert.equal(page.rows.length, 1);
      const row = page.rows[0];
      assert.equal(row.modelAttempts, 2);
      assert.equal(row.inputTokens, 300);
      assert.equal(row.outputTokens, 30);
      assert.equal(row.knownTotals.cacheReadTokens, 240);
      assert.equal(row.cacheReadTokens, partialFields.length ? null : 240);
      assert.deepEqual(row.contributions[0].usages[0].partialFields, partialFields);
      // A new store reads the persisted representation, without the writer's in-memory value.
      const reread = await new RedisTurnExecutionStore(client).get(invocationId);
      assert.deepEqual(reread.watcherModelAttempts.first.usage.partialFields, partialFields);
      assert.deepEqual(reread.watcherModelAttempts.second.usage.partialFields, partialFields);
    } finally {
      await app.close();
    }
  });
}
