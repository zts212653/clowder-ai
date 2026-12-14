/**
 * F232 KD-9 / F322: the recent-works route must be bounded by raw owner-index
 * entries and may only publish a canonical prefix whose timestamp tie group is
 * complete. These are Redis contract tests because an in-memory visible-page
 * stub cannot expose refill or sorted-set tie ordering.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import Fastify from 'fastify';
import Redis from 'ioredis';
import { projectMessageArtifacts } from '../dist/domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisRecentWorkCandidates } from '../dist/domains/cats/services/stores/redis/redis-recent-work-candidates.js';
import { threadsRoutes } from '../dist/routes/threads.js';
import {
  assertRedisIsolationOrThrow,
  cleanupClientKeyspace,
  redisIsolationSkipReason,
} from './helpers/redis-test-helpers.js';

const REDIS_URL = process.env.REDIS_URL;
const OWNER = 'f232-recent-boundary-owner';
const THREADS = [
  { id: 'thread-a', title: 'Thread A', createdBy: OWNER, projectPath: '/target' },
  { id: 'thread-z', title: 'Thread Z', createdBy: OWNER, projectPath: '/other' },
];
const AUTH = { 'x-cat-cafe-user': OWNER };

it('paces one historical Redis slice at a time across owners', async () => {
  let active = 0;
  let peak = 0;
  const order = [];
  const index = new RedisRecentWorkCandidates({
    async eval(_script, _keys, _ownerKey, _messageKey, _time, before, _limit, owner) {
      order.push(owner);
      peak = Math.max(peak, ++active);
      await wait(35);
      active--;
      return before ? [0, '', '', 1, 1, []] : [1, `${owner}-cursor`, '1', 0, 1, []];
    },
  });
  const readiness = ['alice', 'bob'].map((owner) => Promise.withResolvers());
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    for (const [i, owner] of ['alice', 'bob'].entries())
      assert.equal(index.read(owner, readiness[i].resolve), 'pending');
    await Promise.all(readiness.map(({ promise }) => promise));
    assert.equal(peak, 1);
    assert.deepEqual(order, ['alice', 'bob', 'alice', 'bob']);
  } finally {
    clearTimeout(keepAlive);
  }
});

describe('F232 recent works — bounded Redis boundaries', { skip: redisIsolationSkipReason(REDIS_URL) }, () => {
  let app;
  let redis;
  let store;
  let hydratedRawMessages = 0;
  let invalidations;

  const registerApp = async (artifactWorkLineage, acceptedWorkspaceArtifacts) => {
    app = Fastify();
    await app.register(threadsRoutes, {
      threadStore: {
        get: async (id) => THREADS.find((thread) => thread.id === id) ?? null,
        list: async (userId) => (userId === OWNER ? THREADS : []),
        getThreadMemory: async () => null,
      },
      messageStore: store,
      socketManager: { emitToUser: (...event) => invalidations.push(event) },
      acceptedWorkspaceArtifacts,
      taskStore: { listByThread: async () => [], listByThreadPage: async () => ({ tasks: [] }) },
      artifactWorkLineage: {
        current: artifactWorkLineage ?? { resolve: async ({ artifacts }) => artifacts.map(() => undefined) },
        independent: {
          readRecent: async () => ({ artifacts: [], complete: true }),
          readThread: async () => ({ artifacts: [], snapshot: 'empty' }),
        },
      },
    });
  };

  before(async () => {
    assertRedisIsolationOrThrow(REDIS_URL, 'F232RecentWorksBoundaries');
    redis = new Redis(REDIS_URL, { keyPrefix: `f232-recent-boundaries-${process.pid}:` });
    await redis.ping();
  });

  beforeEach(async () => {
    await cleanupClientKeyspace(redis);
    store = new RedisMessageStore(redis, { ttlSeconds: 0 });
    const hydrate = store.hydrateMessages.bind(store);
    store.hydrateMessages = async (ids, options) => {
      hydratedRawMessages += ids.length;
      return hydrate(ids, options);
    };
    hydratedRawMessages = 0;
    invalidations = [];
    await registerApp();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  after(async () => {
    if (!redis) return;
    await cleanupClientKeyspace(redis);
    await redis.quit();
  });

  const appendFile = (timestamp, name, overrides = {}) =>
    store.append({
      userId: OWNER,
      threadId: 'thread-a',
      from: { kind: 'agent', catId: 'codex61-sol' },
      content: name,
      mentions: [],
      timestamp,
      extra: {
        rich: {
          v: 1,
          blocks: [
            {
              kind: 'file',
              v: 1,
              id: name,
              url: `/uploads/${name}`,
              fileName: name,
              mimeType: 'application/pdf',
            },
          ],
        },
      },
      ...overrides,
    });

  const read = async (projectQuery = '') => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/artifacts?view=recent-works&limit=3${projectQuery}`,
      headers: AUTH,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };

  const waitForHistory = async (after = 0) => {
    for (let attempt = 0; attempt < 100 && invalidations.length === after; attempt += 1) await wait(20);
    assert.deepEqual(invalidations.slice(after), [
      [
        OWNER,
        'entrusted_work_projection_invalidated',
        {
          ownerUserId: OWNER,
          reason: 'works_changed',
        },
      ],
    ]);
  };

  const familyCoordinate = (artifact) => {
    const match = /^family-(\d+)\.png$/.exec(artifact.name);
    return match
      ? { contentRef: 'controlled-owner-content-family', ownerRevision: Number(match[1]), currentOwnerRevision: 20 }
      : undefined;
  };

  const registerLineageApp = async (observation) => {
    await app.close();
    await registerApp({
      resolve: async ({ artifacts }) => {
        observation.calls += 1;
        observation.candidates = artifacts.length;
        return artifacts.map(familyCoordinate);
      },
    });
  };

  it('keeps the first homepage request bounded and discovers older structured works after background preparation', async () => {
    const time = Date.now() - 1000;
    const html = await store.append({
      userId: OWNER,
      threadId: THREADS[0].id,
      from: { kind: 'agent', catId: 'codex61-sol' },
      content: 'Here are the published page and report',
      mentions: [],
      timestamp: time,
      extra: {
        rich: {
          v: 1,
          blocks: [
            { kind: 'html_widget', v: 1, id: 'older-page', title: 'Delivered page', html: '<p>Delivered</p>' },
            { kind: 'file', v: 1, id: 'older-report', fileName: 'published.md', url: '/uploads/published.md' },
          ],
        },
      },
    });
    for (let index = 1; index <= 600; index += 1) {
      await store.append({
        userId: OWNER,
        threadId: THREADS[0].id,
        from: { kind: 'agent', catId: 'codex61-sol' },
        content: 'ordinary reply',
        mentions: [],
        timestamp: time + index,
      });
    }
    const first = await read();
    assert.deepEqual(first.artifacts, []);
    assert.equal(first.complete, false);
    assert.equal(first.historyPending, true);
    assert.equal(hydratedRawMessages, 512);
    await waitForHistory();

    const projectScope = '&projectId=%2Ftarget';
    for (const scope of ['', projectScope]) {
      if (scope === projectScope) {
        const after = invalidations.length;
        hydratedRawMessages = 0;
        const coldProject = await read(scope);
        assert.deepEqual(coldProject.artifacts, []);
        assert.equal(coldProject.complete, false);
        assert.equal(coldProject.historyPending, true);
        assert.equal(hydratedRawMessages, 512);
        await waitForHistory(after);
      }
      hydratedRawMessages = 0;
      const warm = await read(scope);
      assert.deepEqual(warm.artifacts.map((item) => item.name).sort(), ['Delivered page', 'published.md']);
      assert.ok(warm.artifacts.every((item) => item.sourceMessageId === html.id));
      assert.equal(warm.nextCursor, undefined);
      assert.equal(warm.historyPending, undefined);
      assert.equal(hydratedRawMessages, 513, 'only the publication should hydrate during history lookup');
    }

    const found = [];
    let cursor;
    let complete = false;
    for (let page = 0; page < 8 && !complete; page += 1) {
      hydratedRawMessages = 0;
      const response = await app.inject({
        url: '/api/artifacts?view=works&read=pages' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        headers: AUTH,
      });
      assert.equal(response.statusCode, 200, response.body);
      const body = response.json();
      found.push(...body.artifacts);
      cursor = body.nextCursor;
      complete = body.complete;
      assert.ok(hydratedRawMessages <= 128);
    }
    assert.equal(complete, true);
    assert.deepEqual(found.map((artifact) => artifact.name).sort(), ['Delivered page', 'published.md']);
    assert.ok(found.every((artifact) => artifact.sourceMessageId === html.id));
    const opened = await app.inject({
      url: `/api/threads/${THREADS[0].id}/artifacts/${html.id}/blocks/older-page`,
      headers: AUTH,
    });
    assert.equal(opened.statusCode, 200);
    assert.equal(opened.json().block.html, '<p>Delivered</p>');
    await store.softDelete(html.id, OWNER);
    assert.deepEqual((await read()).artifacts, []);
  });

  it('late rich publication invalidates material projections while prose and thinking updates do not', async () => {
    const message = await store.append({
      userId: OWNER,
      threadId: THREADS[0].id,
      from: { kind: 'agent', catId: 'codex61-sol' },
      content: 'already saved response',
      mentions: [],
      timestamp: Date.now(),
    });
    const changed = [];
    store.onTimelineChanged = (updated) => changed.push(updated);
    await store.augmentStreamMetadata(message.id, { thinking: 'still writing' });
    assert.equal(changed.length, 0);
    await store.augmentStreamMetadata(message.id, {
      extra: {
        rich: {
          v: 1,
          blocks: [{ kind: 'file', v: 1, id: 'late-file', url: '/uploads/current.pdf', fileName: 'current.pdf' }],
        },
      },
    });
    assert.equal(changed.length, 1);
    assert.equal(changed[0].extra.rich.blocks[0].fileName, 'current.pdf');
    await store.augmentStreamMetadata(message.id, { extra: { rich: changed[0].extra.rich } });
    assert.equal(changed.length, 1, 'replaying the same rich result is not a new material invalidation');
    await store.updateExtra(message.id, {
      rich: {
        v: 1,
        blocks: [{ kind: 'file', v: 1, id: 'revision', url: '/uploads/revision.pdf', fileName: 'revision.pdf' }],
      },
    });
    assert.equal(changed.length, 2);
    assert.equal(changed[1].extra.rich.blocks[0].fileName, 'revision.pdf');
  });

  it('bounds actual Redis hydration across invisible-message refill', async () => {
    const time = Date.now();
    await appendFile(time, 'old-visible-work.pdf');
    for (let index = 1; index <= 700; index += 1) {
      await appendFile(time + index, `queued-${index}.pdf`, {
        from: { kind: 'user', userId: OWNER },
        deliveryStatus: 'queued',
      });
    }

    hydratedRawMessages = 0;
    const cold = await read();
    assert.deepEqual(cold.artifacts, []);
    assert.equal(cold.complete, false);
    assert.equal(hydratedRawMessages, 512);
    await waitForHistory();

    hydratedRawMessages = 0;
    const result = await read();
    assert.equal(hydratedRawMessages, 513, 'queued human attachments should not hydrate during history lookup');
    assert.deepEqual(
      result.artifacts.map((item) => item.name),
      ['old-visible-work.pdf'],
    );
  });

  it('reads the selected thread index, preserving gallery and applied-receipt fields', async () => {
    const time = Date.now();
    const gallery = await appendFile(time, 'unused.pdf', {
      extra: {
        rich: {
          v: 1,
          blocks: [
            { kind: 'media_gallery', v: 1, id: 'target', items: [{ url: '/uploads/target.png', alt: 'target.png' }] },
          ],
        },
      },
    });
    const receipt = await store.append({
      userId: OWNER,
      threadId: THREADS[0].id,
      from: { kind: 'system', service: 'content-modification' },
      replyTo: gallery.id,
      timestamp: time + 1,
      content: 'Applied workspace change',
      mentions: [],
      extra: {
        systemKind: 'content_modification_receipt',
        contentModificationReceiptV1: {
          v: 1,
          state: 'applied',
          requestId: `f309-modification-${'a'.repeat(64)}`,
          sourceMessageId: gallery.id,
          targetCatId: 'codex61-sol',
          taskId: 'workspace-task',
          candidateRef: 'workspace-candidate',
          receiptRef: 'workspace-receipt',
          observedAt: time + 1,
          followUp: { kind: 'none', reason: 'not_applicable' },
        },
      },
    });
    await appendFile(time + 2, 'foreign-system.pdf', {
      userId: 'other-owner',
      from: { kind: 'system', service: 'workspace-fixture' },
    });
    const receipts = [];
    await app.close();
    await registerApp(undefined, {
      current: {
        read: async ({ receipts: projected }) => {
          receipts.push(...projected.map((item) => item.messageId));
          return [];
        },
      },
    });

    let appended = 0;
    const observed = [];
    for (const backgroundCount of [511, 512, 600]) {
      for (; appended < backgroundCount; appended += 1) {
        await appendFile(time + 3 + appended, 'other-project.pdf', {
          threadId: THREADS[1].id,
          extra: {},
        });
      }
      hydratedRawMessages = 0;
      const result = await read('&projectId=%2Ftarget');
      observed.push({
        names: result.artifacts.map((work) => work.name),
        complete: result.complete,
        hydrated: hydratedRawMessages,
      });
    }
    assert.deepEqual(
      observed,
      [3, 0, 0].map((hydrated) => ({
        names: ['target.png'],
        complete: true,
        hydrated,
      })),
    );
    assert.deepEqual(receipts, [receipt.id, receipt.id, receipt.id]);
  });

  it('completes a same-timestamp group before applying cross-thread and publication tie order', async () => {
    const time = Date.now();
    for (let index = 0; index < 100; index += 1) {
      await appendFile(time, `equal-time-${index}.pdf`, {
        threadId: index % 2 === 0 ? 'thread-z' : 'thread-a',
      });
    }
    await store.append({
      userId: OWNER,
      threadId: 'thread-a',
      from: { kind: 'agent', catId: 'opus55' },
      content: 'gallery',
      mentions: [],
      timestamp: time,
      extra: {
        rich: {
          v: 1,
          blocks: [
            {
              kind: 'media_gallery',
              v: 1,
              id: 'tie-gallery',
              items: Array.from({ length: 5 }, (_, index) => ({
                url: `/uploads/gallery-${index}.png`,
                caption: `gallery-${index}.png`,
              })),
            },
          ],
        },
      },
    });

    const result = await read();
    const completeProjection = [];
    for (const thread of THREADS) {
      const history = await store.getByThread(thread.id, 1_000, OWNER, { includeQueuedCatMessages: true });
      completeProjection.push(
        ...projectMessageArtifacts(history).map((artifact) => ({
          ...artifact,
          threadId: thread.id,
          threadTitle: thread.title,
        })),
      );
    }
    const expected = projectRecentWorks(completeProjection, 'unavailable', 3);

    assert.deepEqual(
      result.artifacts.map((artifact) => [artifact.threadId, artifact.sourceMessageId, artifact.name]),
      expected.map((artifact) => [artifact.threadId, artifact.sourceMessageId, artifact.name]),
    );
    assert.equal(result.complete, true);
  });

  it('projects lineage before limiting versions from separate messages', async () => {
    const time = Date.now();
    await appendFile(time + 1, 'independent-b.pdf');
    await appendFile(time + 2, 'independent-a.pdf');
    for (let revision = 1; revision <= 20; revision += 1) {
      const name = `family-${revision}.png`;
      await appendFile(time + 100 + revision, name, {
        extra: {
          rich: {
            v: 1,
            blocks: [
              {
                kind: 'media_gallery',
                v: 1,
                id: `gallery-${revision}`,
                items: [{ url: `/uploads/${name}`, caption: name }],
              },
            ],
          },
        },
      });
    }
    const observation = { calls: 0, candidates: 0 };
    await registerLineageApp(observation);

    const result = await read();

    assert.equal(result.complete, true);
    assert.equal(observation.calls, 1);
    assert.equal(observation.candidates, 22);
    assert.deepEqual(
      result.artifacts.map((artifact) => artifact.name),
      ['family-20.png', 'independent-a.pdf', 'independent-b.pdf'],
    );
  });

  it('projects lineage before limiting versions published together in one gallery', async () => {
    const time = Date.now();
    const familyItems = Array.from({ length: 20 }, (_, index) => ({
      url: `/uploads/family-${index + 1}.png`,
      caption: `family-${index + 1}.png`,
    }));
    await store.append({
      userId: OWNER,
      threadId: 'thread-a',
      from: { kind: 'agent', catId: 'opus55' },
      content: 'version gallery',
      mentions: [],
      timestamp: time,
      extra: {
        rich: {
          v: 1,
          blocks: [
            {
              kind: 'media_gallery',
              v: 1,
              id: 'version-gallery',
              items: [
                ...familyItems,
                { url: '/uploads/independent-a.pdf', caption: 'independent-a.pdf' },
                { url: '/uploads/independent-b.pdf', caption: 'independent-b.pdf' },
              ],
            },
          ],
        },
      },
    });
    const observation = { calls: 0, candidates: 0 };
    await registerLineageApp(observation);

    const result = await read();

    assert.equal(result.complete, true);
    assert.equal(observation.calls, 1);
    assert.equal(observation.candidates, 22);
    assert.deepEqual(
      result.artifacts.map((artifact) => artifact.name),
      ['family-20.png', 'independent-a.pdf', 'independent-b.pdf'],
    );
  });

  it('withholds only an incomplete older tie group and retains its proven newer prefix', async () => {
    const time = Date.now();
    for (let index = 0; index < 600; index += 1) {
      await appendFile(time, `oversized-tie-${index}.pdf`, {
        threadId: index % 2 === 0 ? 'thread-z' : 'thread-a',
      });
    }
    await appendFile(time + 10, 'safe-older.pdf');
    await appendFile(time + 20, 'safe-newest.pdf');

    hydratedRawMessages = 0;
    const result = await read();

    assert.ok(hydratedRawMessages <= 512 + 256, 'one bounded candidate slice may inspect the gap');
    assert.equal(result.complete, false);
    assert.deepEqual(
      result.artifacts.map((artifact) => artifact.name),
      ['safe-newest.pdf', 'safe-older.pdf'],
    );
    await waitForHistory();
  });

  it('keeps historical candidates inside the authorized owner and project', async () => {
    const time = Date.now();
    const owned = await appendFile(time, 'owned.pdf');
    await appendFile(time + 1, 'other-project.pdf', { threadId: 'thread-z' });
    await appendFile(time + 2, 'unlisted-thread.pdf', { threadId: 'foreign-thread' });
    const foreign = await appendFile(time + 3, 'foreign-owner.pdf', { userId: 'foreign-owner' });
    await appendFile(time + 4, 'expired-workspace.png', {
      extra: {
        rich: {
          v: 1,
          blocks: [
            {
              kind: 'media_gallery',
              v: 1,
              id: 'expired-gallery',
              items: [
                {
                  url: '/api/workspace/file/raw?worktreeId=expired-worktree&path=missing.png',
                  alt: 'Expired screenshot',
                },
              ],
            },
          ],
        },
      },
    });
    // Even a stale owner-index entry must not authorize another account's message.
    await redis.zadd('msg:user:' + OWNER, time + 3, foreign.id);
    for (let index = 0; index < 520; index += 1) {
      await store.append({
        threadId: 'thread-a',
        userId: OWNER,
        from: { kind: 'user', userId: OWNER },
        content: 'Ordinary discussion',
        mentions: [],
        timestamp: time + 5 + index,
      });
    }

    const cold = await read('&projectId=%2Ftarget');
    assert.deepEqual(cold.artifacts, []);
    await waitForHistory();
    const result = await read('&projectId=%2Ftarget');
    assert.deepEqual(
      result.artifacts.map((artifact) => [artifact.name, artifact.sourceMessageId]),
      [['owned.pdf', owned.id]],
    );
    const after = invalidations.length;
    hydratedRawMessages = 0;
    const coldLobby = await read();
    assert.deepEqual(coldLobby.artifacts, []);
    assert.equal(coldLobby.complete, false);
    assert.equal(coldLobby.historyPending, true);
    assert.equal(hydratedRawMessages, 512);
    await waitForHistory(after);
    const lobby = await read();
    assert.equal(lobby.historyPending, undefined);
    assert.equal(lobby.complete, true);
    assert.deepEqual(
      lobby.artifacts.map((artifact) => artifact.name),
      ['other-project.pdf', 'owned.pdf'],
    );
  });
});
