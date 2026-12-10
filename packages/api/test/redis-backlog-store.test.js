/**
 * RedisBacklogStore tests
 * 有 Redis → 测全量；无 Redis → skip
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import {
  assertRedisIsolationOrThrow,
  cleanupPrefixedRedisKeys,
  redisIsolationSkipReason,
} from './helpers/redis-test-helpers.js';

const REDIS_URL = process.env.REDIS_URL;

describe('RedisBacklogStore', { skip: redisIsolationSkipReason(REDIS_URL) }, () => {
  let RedisBacklogStore;
  let createRedisClient;
  let redis;
  let store;
  let connected = false;
  let originalDateNow;

  before(async () => {
    assertRedisIsolationOrThrow(REDIS_URL, 'RedisBacklogStore');

    const storeModule = await import('../dist/domains/cats/services/stores/redis/RedisBacklogStore.js');
    RedisBacklogStore = storeModule.RedisBacklogStore;
    const redisModule = await import('@cat-cafe/shared/utils');
    createRedisClient = redisModule.createRedisClient;

    redis = createRedisClient({ url: REDIS_URL });
    try {
      await redis.ping();
      connected = true;
    } catch {
      console.warn('[redis-backlog-store.test] Redis unreachable, skipping tests');
      await redis.quit().catch(() => {});
      return;
    }
    store = new RedisBacklogStore(redis, { ttlSeconds: 120 });
  });

  after(async () => {
    if (redis && connected) {
      await cleanupPrefixedRedisKeys(redis, ['backlog:item:*', 'backlog:items:user:*']);
      await redis.quit();
    }
  });

  beforeEach(async (t) => {
    if (!connected) return t.skip('Redis not connected');
    await cleanupPrefixedRedisKeys(redis, ['backlog:item:*', 'backlog:items:user:*']);
    originalDateNow = Date.now;
  });

  afterEach(() => {
    if (originalDateNow) {
      Date.now = originalDateNow;
    }
  });

  async function createDispatchedItem(title) {
    const created = await store.create({
      userId: 'default-user',
      title,
      summary: `${title} summary`,
      priority: 'p1',
      tags: ['lease'],
      createdBy: 'user',
    });

    await store.suggestClaim(created.id, {
      catId: 'codex',
      why: 'ready',
      plan: 'dispatch + lease',
      requestedPhase: 'coding',
    });
    await store.decideClaim(created.id, {
      decision: 'approve',
      decidedBy: 'default-user',
    });
    await store.markDispatched(created.id, {
      threadId: `thread-${created.id}`,
      threadPhase: 'coding',
      dispatchedBy: 'default-user',
    });
    return created.id;
  }

  it('ensureTaskBackedItem atomically reuses one deterministic projection under concurrency', async (t) => {
    if (!connected) return t.skip('Redis not connected');
    const input = {
      userId: 'default-user',
      taskId: 'task-f287',
      featureId: 'F287',
      title: 'F287 durable task',
      summary: 'Task truth already exists in this thread',
      createdBy: 'codex-sol',
    };

    const [first, second] = await Promise.all([store.ensureTaskBackedItem(input), store.ensureTaskBackedItem(input)]);

    assert.equal(first.id, 'task:task-f287');
    assert.equal(second.id, first.id);
    assert.equal((await store.listByUser('default-user')).length, 1);
    assert.deepEqual(first.tags, ['source:task', 'feature:f287']);
  });

  it('concurrent acquire by different cats: only one succeeds', async () => {
    const itemId = await createDispatchedItem('acquire-race');

    const results = await Promise.allSettled([
      store.acquireLease(itemId, {
        catId: 'codex',
        ttlMs: 60_000,
        actorId: 'default-user',
      }),
      store.acquireLease(itemId, {
        catId: 'opus',
        ttlMs: 60_000,
        actorId: 'default-user',
      }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const latest = await store.get(itemId);
    assert.ok(latest?.lease);
    assert.equal(latest?.lease?.state, 'active');
    assert.ok(['codex', 'opus'].includes(latest?.lease?.ownerCatId ?? ''));
  });

  it('concurrent heartbeat vs reclaim at expiry boundary: exactly one transition wins', async () => {
    const itemId = await createDispatchedItem('heartbeat-reclaim-race');
    await store.acquireLease(itemId, {
      catId: 'codex',
      ttlMs: 2_000,
      actorId: 'default-user',
    });

    const seeded = await store.get(itemId);
    assert.ok(seeded?.lease);
    if (!seeded?.lease) return;

    const beforeExpiry = seeded.lease.expiresAt - 1;
    const afterExpiry = seeded.lease.expiresAt + 1;
    const timestamps = [beforeExpiry, afterExpiry];
    Date.now = () => timestamps.shift() ?? afterExpiry;

    const results = await Promise.allSettled([
      store.heartbeatLease(itemId, {
        catId: 'codex',
        ttlMs: 5_000,
        actorId: 'default-user',
      }),
      store.reclaimExpiredLease(itemId, {
        actorId: 'default-user',
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const latest = await store.get(itemId);
    assert.ok(latest?.lease);
    if (!latest?.lease) return;

    assert.ok(latest.lease.state === 'active' || latest.lease.state === 'reclaimed');
    const heartbeatCount = latest.audit.filter((entry) => entry.action === 'lease_heartbeat').length;
    const reclaimCount = latest.audit.filter((entry) => entry.action === 'lease_reclaimed').length;
    assert.equal(heartbeatCount + reclaimCount, 1);
  });
});

function createFakeRedisClient() {
  const hashes = new Map();
  const zsets = new Map();

  function hsetSync(key, fields) {
    const existing = hashes.get(key) ?? {};
    for (const [field, value] of Object.entries(fields)) {
      existing[field] = String(value);
    }
    hashes.set(key, existing);
  }

  function hdelSync(key, ...fields) {
    const existing = hashes.get(key);
    if (!existing) return 0;
    let deleted = 0;
    for (const field of fields) {
      if (field in existing) {
        delete existing[field];
        deleted += 1;
      }
    }
    return deleted;
  }

  function zaddSync(key, score, member) {
    const list = zsets.get(key) ?? [];
    const filtered = list.filter((entry) => entry.member !== member);
    filtered.push({ score: Number(score), member });
    zsets.set(key, filtered);
  }

  return {
    hashes,
    async hgetall(key) {
      return { ...(hashes.get(key) ?? {}) };
    },
    async zrevrange(key, start, stop) {
      const list = [...(zsets.get(key) ?? [])].sort((a, b) => b.score - a.score);
      const end = stop < 0 ? list.length + stop + 1 : stop + 1;
      return list.slice(start, end).map((entry) => entry.member);
    },
    multi() {
      const ops = [];
      const pipeline = {
        hset(key, fields) {
          ops.push(() => {
            hsetSync(key, fields);
            return [null, 1];
          });
          return pipeline;
        },
        hdel(key, ...fields) {
          ops.push(() => [null, hdelSync(key, ...fields)]);
          return pipeline;
        },
        hgetall(key) {
          ops.push(() => [null, { ...(hashes.get(key) ?? {}) }]);
          return pipeline;
        },
        zadd(key, score, member) {
          ops.push(() => {
            zaddSync(key, score, member);
            return [null, 1];
          });
          return pipeline;
        },
        expire() {
          ops.push(() => [null, 1]);
          return pipeline;
        },
        async exec() {
          return ops.map((op) => op());
        },
      };
      return pipeline;
    },
  };
}

describe('RedisBacklogStore dependencies persistence (#2327)', () => {
  it('round-trips dependencies on create/refresh/clear and skips unchanged re-imports without audit spam', async () => {
    const { RedisBacklogStore } = await import('../dist/domains/cats/services/stores/redis/RedisBacklogStore.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { backlogRoutes } = await import('../dist/routes/backlog.js');

    const fakeRedis = createFakeRedisClient();
    const backlogStore = new RedisBacklogStore(fakeRedis, { ttlSeconds: 120 });
    const tempDir = await mkdtemp(join(tmpdir(), 'cat-cafe-redis-backlog-deps-'));
    const backlogDocPath = join(tempDir, 'BACKLOG.md');
    const featuresDir = join(tempDir, 'features');
    await mkdir(featuresDir, { recursive: true });

    await writeFile(
      backlogDocPath,
      [
        '# Clowder AI Feature Roadmap',
        '',
        '| ID | 名称 | Status | Owner | Link |',
        '|----|------|--------|-------|------|',
        '| F058 | Mission Graph | in-progress | 三猫 | [F058](features/F058-mission-graph.md) |',
        '',
      ].join('\n'),
    );

    await writeFile(
      join(featuresDir, 'F058-mission-graph.md'),
      [
        '---',
        'feature_ids: [F058]',
        'status: in-progress',
        '---',
        '',
        '# F058 — Mission Graph',
        '',
        '## Dependencies',
        '',
        '- **Evolved from**: F049',
        '- **Blocked by**: F052',
        '- **Related**: F037',
        '',
      ].join('\n'),
    );

    const app = Fastify();
    await app.register(backlogRoutes, {
      backlogStore,
      threadStore: new ThreadStore(),
      messageStore: new MessageStore(),
      backlogDocPath,
      featuresDir,
    });

    const headers = { 'x-cat-cafe-user': 'default-user' };

    try {
      // 1. Initial import persists dependencies via RedisBacklogStore.create()
      const firstImport = await app.inject({
        method: 'POST',
        url: '/api/backlog/import-active-features',
        headers,
      });
      assert.equal(firstImport.statusCode, 200);
      const firstBody = firstImport.json();
      assert.equal(firstBody.imported, 1);
      assert.equal(firstBody.refreshed, 0);
      assert.equal(firstBody.skipped, 0);
      assert.equal(firstBody.totalActive, 1);

      const listRes = await app.inject({
        method: 'GET',
        url: '/api/backlog/items',
        headers,
      });
      assert.equal(listRes.statusCode, 200);
      const [item] = listRes.json().items;
      assert.deepEqual(item.dependencies, {
        evolvedFrom: ['f049'],
        blockedBy: ['f052'],
        related: ['f037'],
      });
      assert.deepEqual(
        item.audit.map((entry) => entry.action),
        ['created'],
      );

      // 2. Re-importing unchanged docs must skip (refreshed = 0, no duplicate refreshed audit)
      const secondImport = await app.inject({
        method: 'POST',
        url: '/api/backlog/import-active-features',
        headers,
      });
      assert.equal(secondImport.statusCode, 200);
      assert.equal(secondImport.json().refreshed, 0);
      assert.equal(secondImport.json().skipped, 1);

      const afterSecond = await backlogStore.get(item.id);
      assert.deepEqual(
        afterSecond?.audit.map((entry) => entry.action),
        ['created'],
      );

      // 3. Removing dependencies from the feature doc clears dependencies in Redis hash
      await writeFile(
        join(featuresDir, 'F058-mission-graph.md'),
        ['---', 'feature_ids: [F058]', 'status: in-progress', '---', '', '# F058 — Mission Graph', ''].join('\n'),
      );

      const thirdImport = await app.inject({
        method: 'POST',
        url: '/api/backlog/import-active-features',
        headers,
      });
      assert.equal(thirdImport.statusCode, 200);
      assert.equal(thirdImport.json().refreshed, 1);

      const afterClear = await backlogStore.get(item.id);
      assert.equal(afterClear?.dependencies, undefined);

      // 4. Subsequent re-import after clearing dependencies is also skipped cleanly
      const fourthImport = await app.inject({
        method: 'POST',
        url: '/api/backlog/import-active-features',
        headers,
      });
      assert.equal(fourthImport.statusCode, 200);
      assert.equal(fourthImport.json().refreshed, 0);
      assert.equal(fourthImport.json().skipped, 1);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
