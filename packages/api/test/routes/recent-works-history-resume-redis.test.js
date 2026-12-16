import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import Fastify from 'fastify';
import { RedisMessageStore } from '../../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisRecentWorkCandidates } from '../../dist/domains/cats/services/stores/redis/redis-recent-work-candidates.js';
import { registerWorktrees } from '../../dist/domains/workspace/workspace-security.js';
import { threadsRoutes } from '../../dist/routes/threads.js';
import { ownedRedisFixture } from '../helpers/owned-redis-fixture.js';

const owned = ownedRedisFixture('recent-works-history', { windowsTcp: true });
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

async function makeHistory(t, missingCount, fillerCount, { unresolvableLinks = 0, workspaceImage = false } = {}) {
  const redis = owned.client(`recent-work-history-${process.pid}-${missingCount}:`);
  await redis.connect();
  const app = Fastify();
  const root = await mkdtemp(join(tmpdir(), 'recent-works-resume-'));
  t.after(async () => {
    await app.close();
    await redis.quit();
    await rm(root, { recursive: true, force: true });
  });
  const worktreeId = `recent-works-resume-${process.pid}-${missingCount}`;
  const workspaceUrl = (path) => `/api/workspace/file/raw?${new URLSearchParams({ worktreeId, path })}`;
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
  for (const fileName of workspaceImage ? [] : ['doc-old.md', 'doc-new.md']) {
    await append(fileName, {
      rich: {
        v: 1,
        blocks: [{ kind: 'file', v: 1, id: fileName, fileName, url: `/uploads/${fileName}` }],
      },
    });
  }
  await Promise.all(
    Array.from({ length: unresolvableLinks }, (_, index) =>
      append(`[Earlier delivery](/unregistered-recent-works-fixture/file-${index}.md)`),
    ),
  );
  if (workspaceImage) await writeFile(join(root, 'published.png'), 'published workspace file');
  const imageUrl = workspaceImage ? workspaceUrl('published.png') : 'https://media.example.invalid/published.png';
  await append('Published image', {
    rich: {
      v: 1,
      blocks: [{ kind: 'media_gallery', v: 1, id: 'published', items: [{ url: imageUrl, alt: 'published.png' }] }],
    },
  });
  await Promise.all(
    Array.from({ length: missingCount }, (_, index) => {
      const fileName = `missing-${index}.png`;
      const url = workspaceUrl(fileName);
      return append(fileName, {
        rich: {
          v: 1,
          blocks: [{ kind: 'media_gallery', v: 1, id: fileName, items: [{ url, alt: fileName }] }],
        },
      });
    }),
  );
  await Promise.all(
    Array.from({ length: 300 }, (_, index) =>
      append(`[PR](https://example.invalid/pull/${index}) and [readme](docs/README.md)`),
    ),
  );
  await Promise.all(Array.from({ length: fillerCount }, () => append('Ordinary reply')));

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
  const warmHistory = async () => {
    assert.equal((await read()).historyPending, true);
    await waitUntilReady(1);
  };
  return { read, root, waitUntilReady, warmHistory };
}

describe('Recent works history pagination', () => {
  it('finds older uploads and remote media behind prose links and 35 missing workspace files', async (t) => {
    const { read, root, warmHistory } = await makeHistory(t, 35, 512);
    await warmHistory();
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
    const { read, waitUntilReady, warmHistory } = await makeHistory(t, 256, 724);
    await warmHistory();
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
    const { read, waitUntilReady, warmHistory } = await makeHistory(t, 0, 4250, { unresolvableLinks: 520 });
    await warmHistory();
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

  it('requests a follow-up for unchecked workspace links after the history is exhausted', async (t) => {
    const { read } = await makeHistory(t, 34, 0, { workspaceImage: true });
    const cold = await read();
    assert.deepEqual(cold.artifacts, []);
    assert.equal(cold.complete, false);
    assert.equal(cold.historyPending, true);

    const settled = await read();
    assert.deepEqual(
      settled.artifacts.map(({ name }) => name),
      ['published.png'],
    );
    assert.equal(settled.historyPending, undefined);
  });

  it('refills a full window after confirmed missing raw links while retaining an unchecked delivery', async (t) => {
    const { read, root, waitUntilReady, warmHistory } = await makeHistory(t, 512, 724);
    await writeFile(join(root, 'missing-447.png'), 'workspace delivery initially beyond the stat budget');
    await warmHistory();
    assert.equal((await read()).historyPending, true);
    await waitUntilReady(2);

    const blocked = await read();
    assert.deepEqual(blocked.artifacts, []);
    assert.equal(blocked.historyPending, true);
    await waitUntilReady(3);

    const resolved = await read();
    assert.deepEqual(
      resolved.artifacts.map(({ name }) => name),
      ['missing-447.png', 'published.png', 'doc-new.md'],
    );
    assert.equal(resolved.historyPending, undefined);
  });
});

it('hydrates relative deliveries without filling the candidate window with prose links', async (t) => {
  const redis = owned.client('recent-works-relative:');
  await redis.connect();
  t.after(() => redis.quit());
  const store = new RedisMessageStore(redis, { ttlSeconds: 0 });
  const append = (content) =>
    store.append({
      userId: owner,
      threadId: thread.id,
      from: { kind: 'agent', catId: 'codex61-sol' },
      content,
      mentions: [],
      timestamp: Date.now(),
    });
  const deliveries = [
    '[report](report.html)',
    '[note](./exports/note%20one.md)',
    '[report](<项目 总结.html>)',
    '[document](<报告 中文.docx> "final")',
    '[note](plan(1).md)',
    '[plot](plot(1).png)',
    '[nested](plot((2)).png)',
    '[escaped](plan\\(2\\).md)',
    '[docs](docs/README.md)[report](report(2).html).',
  ];
  const expectedIds = [];
  for (const content of deliveries) expectedIds.push((await append(content)).id);
  await append('[docs](docs/README.md) [external](https://example.invalid/page.html) [up](../report.html)');
  await append('[docs](<docs/报告 中文.docx>) [docs](docs/README(1).md) [up](../plot(1).png)');
  await append('[line](plan(1).md:3) [ref](<报告 中文.docx#page>) [url](report(1).html?x=1)');
  await append('[external](https://example.invalid/plot(1).png) [invalid](报告 中文.docx)');
  const ready = Promise.withResolvers();
  assert.equal(store.getRecentOwnerWorkCandidates(owner, ready.resolve), 'pending');
  await ready.promise;
  const history = await store.getRecentOwnerWorkCandidates(owner);
  const ids = [];
  for await (const batch of history.batches(new Set())) ids.push(...batch.messages.map((message) => message.id));
  assert.deepEqual(ids.sort(), expectedIds.sort());
});

it('scopes historical candidate hydration to authorized project threads', async (t) => {
  const redis = owned.client('recent-works-scoped:');
  await redis.connect();
  t.after(() => redis.quit());
  const store = new RedisMessageStore(redis, { ttlSeconds: 0 });
  const append = (userId, threadId, name) =>
    store.append({
      userId,
      threadId,
      from: { kind: 'agent', catId: 'codex61-sol' },
      content: name,
      mentions: [],
      timestamp: Date.now(),
      extra: { rich: { v: 1, blocks: [{ kind: 'file', v: 1, id: name, fileName: name, url: '/uploads/' + name }] } },
    });
  const inProject = await append(owner, thread.id, 'project.md');
  await append(owner, 'out-of-scope', 'outside.md');
  await append('other-owner', thread.id, 'other.md');
  const scope = { threadIds: [thread.id] };
  const ready = Promise.withResolvers();
  assert.equal(store.getRecentOwnerWorkCandidates(owner, ready.resolve, scope), 'pending');
  await ready.promise;
  const history = await store.getRecentOwnerWorkCandidates(owner, undefined, scope);
  const ids = [];
  for await (const batch of history.batches(new Set())) ids.push(...batch.messages.map((message) => message.id));
  assert.deepEqual(ids, [inProject.id]);
});
