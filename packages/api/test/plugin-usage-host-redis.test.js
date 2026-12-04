import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRedisClient } from '@cat-cafe/shared/utils';
import { RedisInvocationRecordStore } from '../dist/domains/cats/services/stores/redis/RedisInvocationRecordStore.js';
import { neutralFixture } from './helpers/neutral-host-fixture.js';
import {
  assertRedisIsolationOrThrow,
  cleanupClientKeyspace,
  redisIsolationSkipReason,
} from './helpers/redis-test-helpers.js';

const redisUrl = process.env.REDIS_URL;

test(
  'the owner webhook pages historical usage without disclosing foreign or deleted threads',
  {
    skip: redisIsolationSkipReason(redisUrl),
  },
  async (t) => {
    assertRedisIsolationOrThrow(redisUrl, 'Plugin usage host');
    const keyPrefix = `test:plugin-usage:${randomUUID()}:`;
    const redis = createRedisClient({ url: redisUrl, keyPrefix });
    t.after(async () => {
      await cleanupClientKeyspace(redis);
      await redis.quit();
    });
    const store = new RedisInvocationRecordStore(redis);
    const fixture = await neutralFixture(t, { invocationRecordStore: store, pluginId: 'official.usage-lens' });
    const foreign = await fixture.threads.create('owner-b', 'foreign');
    const deleted = await fixture.threads.create(fixture.owner, 'deleted');
    const recordedAt = Date.now() - 1000;
    const historical = async (threadId, userId, usageByCat) => {
      const { invocationId } = await store.create({
        threadId,
        userId,
        targetCats: Object.keys(usageByCat),
        intent: 'execute',
        idempotencyKey: randomUUID(),
        actionLeaseCarrier: { kind: 'none' },
      });
      // Write the pre-index hash shape to exercise the migration from stored facts.
      await redis.hset(
        `invoc:${invocationId}`,
        'status',
        'succeeded',
        'usageByCat',
        JSON.stringify(usageByCat),
        'usageRecordedAt',
        recordedAt,
      );
      return invocationId;
    };
    const own = await historical(fixture.thread.id, fixture.owner, {
      opus: {
        inputTokens: 100,
        costUsd: 0.01,
        costEstimated: false,
        executionAccount: { accountRef: 'sensitive-local-account', displayName: 'private@example.invalid' },
      },
      codex: { inputTokens: 210, costUsd: 0.02, costEstimated: true },
    });
    await historical(foreign.id, 'owner-b', { opus: { inputTokens: 999 } });
    await historical(foreign.id, fixture.owner, { opus: { inputTokens: 999 } });
    await historical(fixture.thread.id, 'owner-b', { opus: { inputTokens: 999 } });
    await historical(deleted.id, fixture.owner, { opus: { inputTokens: 999 } });
    await fixture.threads.softDelete(deleted.id);
    const backfill = fileURLToPath(new URL('../dist/scripts/backfill-invocation-usage-index.js', import.meta.url));
    for (const _ of [1, 2]) {
      assert.match(
        execFileSync(process.execPath, [backfill, '--redis-url', redisUrl, '--key-prefix', keyPrefix], {
          encoding: 'utf8',
        }),
        /usage history index is ready/,
      );
    }
    assert.equal(
      await redis.type(
        `invoc-usage:v1:${Buffer.byteLength(fixture.owner)}:${fixture.owner}:thread:${fixture.thread.id}`,
      ),
      'zset',
    );
    store.scanAll = () => assert.fail('usage must never call scanAll');
    redis.scan = () => assert.fail('ready usage history must never scan the keyspace');
    await assert.rejects(fixture.host().usage.listInvocations({}), /authenticated owner request/);

    const list = async (filter) => {
      const response = await fixture.httpGet('usage', 'listInvocations', filter);
      assert.equal(response.statusCode, 200, response.body);
      const body = response.json();
      assert.equal(body.available, true, 'the production module carrier must expose host.usage');
      return body.result;
    };
    const first = await list({ sinceMs: recordedAt, limit: 1 });
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    const second = await list({ sinceMs: recordedAt, limit: 1, cursor: first.nextCursor });
    const rows = [...first.items, ...second.items];
    assert.deepEqual(
      rows.map((row) => [row.invocationId, row.catId, row.usage.costEstimated]),
      [
        [own, 'codex', true],
        [own, 'opus', false],
      ],
    );
    assert.ok(rows.every((row) => row.recordedAt === recordedAt && row.toolCounts === undefined));
    assert.match(rows[1].accountRef, /^[0-9a-f]{24}$/);
    assert.equal(rows[1].usage.executionAccount, undefined);
    assert.equal(second.nextCursor, undefined);
    assert.deepEqual((await list({ threadId: foreign.id })).items, []);
    assert.deepEqual((await list({ threadId: deleted.id })).items, []);
    assert.deepEqual((await list({ catId: 'opus', threadId: fixture.thread.id })).items, [rows[1]]);
    assert.deepEqual((await list({ catId: 'opus' })).items, [rows[1]]);

    const { invocationId: live } = await store.create({
      threadId: fixture.thread.id,
      userId: fixture.owner,
      targetCats: ['opus'],
      intent: 'execute',
      idempotencyKey: randomUUID(),
      actionLeaseCarrier: { kind: 'none' },
    });
    await store.update(live, { status: 'running' });
    await store.update(live, {
      status: 'succeeded',
      usageByCat: { opus: { outputTokens: 23 } },
      toolCounts: { opus: { native: 1, mcp: 1, skill: 1 } },
      usageIdentityByCat: {
        opus: { model: 'fixture-model', provider: 'fixture-provider', carrier: 'fixture-carrier' },
      },
    });
    const [current] = (await list({ threadId: fixture.thread.id, sinceMs: recordedAt + 1 })).items;
    assert.equal(current.invocationId, live);
    assert.deepEqual(current.toolCounts, { native: 1, mcp: 1, skill: 1 });
    assert.deepEqual(
      [current.model, current.provider, current.carrier],
      ['fixture-model', 'fixture-provider', 'fixture-carrier'],
    );
    assert.equal(current.usage.costEstimated, undefined);
    await store.reassignUserId(live, 'owner-b');
    assert.deepEqual((await list({ threadId: fixture.thread.id, sinceMs: recordedAt + 1 })).items, []);
    const migrated = await store.usageIndex.read(
      { userId: 'owner-b', catId: 'opus', sinceMs: recordedAt + 1, untilMs: Date.now() },
      undefined,
      10,
    );
    assert.deepEqual(
      migrated.map(({ invocationId }) => invocationId),
      [live],
    );
  },
);
