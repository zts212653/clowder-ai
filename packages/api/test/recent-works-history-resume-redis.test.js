import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import Fastify from 'fastify';
import Redis from 'ioredis';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisRecentWorkCandidates } from '../dist/domains/cats/services/stores/redis/redis-recent-work-candidates.js';
import { registerWorktrees } from '../dist/domains/workspace/workspace-security.js';
import { threadsRoutes } from '../dist/routes/threads.js';
import { assertRedisIsolationOrThrow, redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

const redisUrl = process.env.REDIS_URL;
const owner = 'recent-work-history-owner';
const thread = { id: 'history-thread', title: 'Work history', createdBy: owner, projectPath: '/history' };
const expected = ['published.png', 'doc-new.md', 'doc-old.md'];

it('does not discard a newer snapshot using an earlier concurrent read', async (t) => {
  const index = new RedisRecentWorkCandidates({
    async eval(_script, _keys, _ownerKey, _messageKey, _time, before) {
      return before
        ? [1, 'older-work', '1', 1, 1, [['older-work', '1']]]
        : [256, 'cursor', '2', 0, 1, Array.from({ length: 256 }, (_, i) => [`candidate-${i}`, '2'])];
    },
  });
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(keepAlive));
  const first = Promise.withResolvers();
  assert.equal(index.read(owner, first.resolve), 'pending');
  await first.promise;

  const resumed = Promise.withResolvers();
  const stale = () => {};
  assert.equal(index.read(owner, resumed.resolve).ids.length, 256);
  assert.equal(index.read(owner, stale).ids.length, 256);
  resumed.resolve.resume = { discardSourceIds: ['candidate-0'] };
  assert.equal(index.read(owner, resumed.resolve), 'pending');
  await resumed.promise;

  stale.resume = { discardSourceIds: ['candidate-1'] };
  assert.equal(index.read(owner, stale), 'pending');
  assert.ok(index.read(owner).ids.includes('candidate-1'));
  assert.ok(index.read(owner).ids.includes('older-work'));
});

async function makeHistory(t, missingCount, fillerCount, unresolvableLinks = 0) {
  assertRedisIsolationOrThrow(redisUrl, 'RecentWorksHistoryResume');
  const redis = new Redis(redisUrl, { keyPrefix: `recent-work-history-${process.pid}-${missingCount}:` });
  const app = Fastify();
  const root = await mkdtemp(join(tmpdir(), 'recent-works-resume-'));
  t.after(async () => {
    await app.close();
    await redis.quit();
    await rm(root, { recursive: true, force: true });
  });
  const worktreeId = `recent-works-resume-${process.pid}-${missingCount}`;
  registerWorktrees([{ id: worktreeId, root, branch: 'test', head: 'test' }]);
  const store = new RedisMessageStore(redis, { ttlSeconds: 0 });
  let timestamp = Date.now() - 10_000;
  const append = (content, extra) =>
    store.append({
      userId: owner,
      threadId: thread.id,
      from: { kind: 'agent', catId: 'codex61-sol' },
      content,
      mentions: [],
      timestamp: timestamp++,
      extra,
    });
  for (const fileName of ['doc-old.md', 'doc-new.md']) {
    await append(fileName, {
      rich: {
        v: 1,
        blocks: [{ kind: 'file', v: 1, id: fileName, fileName, url: `/uploads/${fileName}` }],
      },
    });
  }
  for (let index = 0; index < unresolvableLinks; index += 1) {
    await append(`[Earlier delivery](/unregistered-recent-works-fixture/file-${index}.md)`);
  }
  const imageUrl = 'https://media.example.invalid/published.png';
  await append(`![published.png](${imageUrl})`, {
    rich: {
      v: 1,
      blocks: [{ kind: 'media_gallery', v: 1, id: 'published', items: [{ url: imageUrl, alt: 'published.png' }] }],
    },
  });
  for (let index = 0; index < missingCount; index += 1) {
    const fileName = `missing-${index}.png`;
    const url = `/api/workspace/file/raw?${new URLSearchParams({ worktreeId, path: fileName })}`;
    await append(`![${fileName}](${url})`, {
      rich: {
        v: 1,
        blocks: [{ kind: 'media_gallery', v: 1, id: fileName, items: [{ url, alt: fileName }] }],
      },
    });
  }
  for (let index = 0; index < 300; index += 1) {
    await append(`[PR](https://example.invalid/pull/${index}) and [readme](docs/README.md)`);
  }
  for (let index = 0; index < fillerCount; index += 1) {
    await append('Ordinary reply');
  }

  let invalidations = 0;
  await app.register(threadsRoutes, {
    threadStore: {
      get: async () => thread,
      list: async () => [thread],
      getThreadMemory: async () => null,
    },
    messageStore: store,
    socketManager: {
      emitToUser: () => {
        invalidations += 1;
      },
    },
    taskStore: { listByThread: async () => [] },
    artifactWorkLineage: {
      current: { resolve: async ({ artifacts }) => artifacts.map(() => undefined) },
      independent: {
        readRecent: async () => ({ artifacts: [], complete: true }),
        readThread: async () => ({ artifacts: [], snapshot: 'empty' }),
      },
    },
  });
  const read = async () => {
    const response = await app.inject({
      url: '/api/artifacts?view=recent-works&limit=3',
      headers: { 'x-cat-cafe-user': owner },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const waitUntilReady = async (count) => {
    for (let attempt = 0; attempt < 200 && invalidations < count; attempt += 1) await wait(20);
    assert.equal(invalidations, count, 'one invalidation per bounded history batch');
  };
  assert.equal((await read()).historyPending, true);
  await waitUntilReady(1);
  return { read, root, waitUntilReady };
}

describe('Recent works history pagination', { skip: redisIsolationSkipReason(redisUrl) }, () => {
  it('finds older uploads and remote media behind prose links and 35 missing workspace files', async (t) => {
    const { read, root } = await makeHistory(t, 35, 512);
    const warm = await read();
    assert.deepEqual(
      warm.artifacts.map(({ name }) => name),
      expected,
    );

    await writeFile(join(root, 'missing-34.png'), 'new file at a previously missing path');
    assert.deepEqual(
      (await read()).artifacts.map(({ name }) => name),
      expected,
      'uses the short ENOENT cache',
    );
  });

  it('resumes after a settled 256-candidate batch still has too few valid works', async (t) => {
    const { read, waitUntilReady } = await makeHistory(t, 256, 724);
    const firstBatch = await read();
    assert.deepEqual(firstBatch.artifacts, []);
    assert.equal(firstBatch.historyPending, true);
    await waitUntilReady(2);
    const resumed = await read();
    assert.deepEqual(
      resumed.artifacts.map(({ name }) => name),
      expected,
    );
    assert.equal(resumed.historyPending, undefined);
  });

  it('refills a full candidate window beyond the first 4096 rows and keeps an already verified work', async (t) => {
    const { read, waitUntilReady } = await makeHistory(t, 0, 4250, 520);
    const firstBatch = await read();
    assert.equal(firstBatch.historyPending, true);
    assert.deepEqual(firstBatch.artifacts, []);
    await waitUntilReady(2);
    const secondBatch = await read();
    assert.equal(secondBatch.historyPending, true);
    assert.deepEqual(
      secondBatch.artifacts.map(({ name }) => name),
      ['published.png'],
    );
    await waitUntilReady(3);
    const result = await read();
    assert.deepEqual(
      result.artifacts.map(({ name }) => name),
      expected,
    );
    assert.equal(result.historyPending, undefined);
  });
});
