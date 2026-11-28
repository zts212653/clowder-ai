/**
 * F297 Phase B — Sidebar canonical projection (AC-B4 RED)
 *
 * 契约：服务端必须在**一次请求**里回答所有 Sidebar rows 的
 *   C2 participants / C9 unread+mention / C10 presentation-ready presence。
 *
 * 今天答不了：`?view=sidebar` 只是 `Thread` 减 threadMemory 的减法投影，
 * 不含任何 presence 字段；presence 的 fold（idle/working/done/error）只存在于浏览器
 * （packages/web/src/components/ThreadCatStatus.tsx）。这两条测试锁住该缺口。
 *
 * C10 的判定优先级：active execution 优先；active 消失**不得**被推断为 done。
 * done/error 只能来自 InvocationRecord terminal transition，聊天 activity 不是 lifecycle 证据。
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';

const VALID_PRESENCE = new Set(['idle', 'working', 'done', 'error']);

describe('F297 Sidebar canonical projection', () => {
  let app;
  let threadStore;

  beforeEach(async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    threadStore = new ThreadStore();
  });

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
  });

  async function bootSidebar(opts = {}, logger = false) {
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    app = Fastify({ logger });
    await app.register(threadsRoutes, { threadStore, ...opts });
    await app.ready();
  }

  async function fetchSidebarRows(user = 'alice') {
    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': user },
    });
    assert.equal(res.statusCode, 200);
    return JSON.parse(res.body).threads;
  }

  async function fetchSidebar({ user = 'alice', etag } = {}) {
    return app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: {
        'x-cat-cafe-user': user,
        ...(etag ? { 'if-none-match': etag } : {}),
      },
    });
  }

  it('retains unread child timings only on a slow composition record', async (t) => {
    const { RedisThreadReadStateStore } = await import(
      '../dist/domains/cats/services/stores/redis/RedisThreadReadStateStore.js'
    );
    threadStore.create('alice', 'private-title-canary');
    let clock = 0;
    let projectionMs = 699;
    t.mock.method(performance, 'now', () => clock);
    const rows = [];
    const redis = {
      pipeline() {
        let count = 0;
        return {
          hgetall() {
            count++;
          },
          async exec() {
            clock += 300;
            return Array.from({ length: count }, () => [
              null,
              { lastReadMessageId: 'private-cursor-canary', updatedAt: '1' },
            ]);
          },
        };
      },
    };
    await bootSidebar(
      {
        readStateStore: new RedisThreadReadStateStore(redis),
        messageStore: {
          getUnreadSummaryProjection(cursors) {
            clock += projectionMs;
            return cursors.map(({ threadId }) => ({ threadId, unreadCount: 1, hasUserMention: false }));
          },
        },
      },
      {
        stream: {
          write(line) {
            const row = JSON.parse(line);
            if (row.measurement === 'sidebar_snapshot') rows.push(row);
          },
        },
      },
    );

    const fast = await fetchSidebar();
    assert.equal(fast.statusCode, 200);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].phases.unreadReadMs, 999);
    assert.equal(rows[0].unreadReadStages, undefined);

    projectionMs = 700;
    const slow = await fetchSidebar({ etag: fast.headers.etag });
    assert.equal(slow.statusCode, 304);
    assert.equal(rows.length, 6, 'the slow fields augment the existing log line');
    const summary = rows[3];
    assert.equal(summary.reqId, rows[5].reqId);
    assert.notEqual(summary.reqId, rows[0].reqId);
    assert.equal(summary.stage, 'composition');
    assert.equal(summary.phases.unreadReadMs, 1000);
    assert.deepEqual(summary.unreadReadStages, { cursorReadMs: 300, messageProjectionMs: 700 });
    assert.doesNotMatch(JSON.stringify(summary), /private-title-canary|private-cursor-canary|alice/);
  });

  it('AC-B4: every sidebar row carries a presentation-ready presence (C10)', async () => {
    threadStore.create('alice', 'Idle thread', '/projects/cat-cafe');
    threadStore.create('alice', 'Another thread', '/projects/cat-cafe');
    await bootSidebar();

    const rows = await fetchSidebarRows();
    assert.ok(rows.length >= 2, 'expected the seeded rows');

    for (const row of rows) {
      assert.ok(
        Object.hasOwn(row, 'presence'),
        `row ${row.id} is missing C10 presence — Sidebar would have to re-derive it in the browser`,
      );
      assert.ok(
        VALID_PRESENCE.has(row.presence?.status),
        `row ${row.id} presence.status must be one of ${[...VALID_PRESENCE].join('|')}, got ${JSON.stringify(row.presence)}`,
      );
      // C10 明确禁止把 raw runtime 结构泄给 render 层再仲裁
      assert.equal(
        Object.hasOwn(row, 'activeInvocations'),
        false,
        'raw activeInvocations must not reach the Sidebar DTO',
      );
      assert.equal(Object.hasOwn(row, 'catInvocations'), false, 'raw catInvocations must not reach the Sidebar DTO');
    }
  });

  it('AC-B4: presence composes active execution sparsely, and absence of active is not done', async () => {
    const working = threadStore.create('alice', 'Running thread', '/projects/cat-cafe');
    const quiet = threadStore.create('alice', 'Quiet thread', '/projects/cat-cafe');

    const askedFor = [];
    const presenceSource = {
      // OQ-1 决议：只对 active candidate 稀疏对账，不对全表逐 thread 调用
      async getPresence(threadIds) {
        askedFor.push([...threadIds]);
        return new Map([[working.id, { status: 'working', cats: ['opus5'] }]]);
      },
    };

    await bootSidebar({ presenceSource });
    const rows = await fetchSidebarRows();
    const byId = new Map(rows.map((r) => [r.id, r]));

    assert.equal(byId.get(working.id).presence.status, 'working');
    assert.equal(
      byId.get(quiet.id).presence.status,
      'idle',
      'a thread with no active execution and no terminal evidence must be idle, never done',
    );
    assert.equal(askedFor.length, 1, 'presence must be resolved in one batched call, not per-thread');
  });

  it('OQ-2: validates the exact full Sidebar representation with an opaque ETag', async () => {
    const thread = threadStore.create('alice', 'Snapshot identity', '/projects/cat-cafe');
    threadStore.addParticipants(thread.id, ['codex-sol']);

    let unreadCount = 0;
    let hasUserMention = false;
    let presence = { status: 'idle' };
    const readStateStore = {
      async getUnreadSummaries() {
        return [{ threadId: thread.id, unreadCount, hasUserMention }];
      },
    };
    const presenceSource = {
      async getPresence() {
        return new Map([[thread.id, presence]]);
      },
    };
    await bootSidebar({ readStateStore, messageStore: {}, presenceSource });

    const first = await fetchSidebar();
    assert.equal(first.statusCode, 200);
    assert.match(first.headers.etag, /^"[^"]+"$/, 'ETag must be an opaque quoted validator');
    assert.equal(first.headers['cache-control'], 'private, no-cache');
    assert.match(first.headers['server-timing'], /sidebar-compose;dur=/);
    assert.match(first.headers['server-timing'], /sidebar-serialize;dur=/);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.threads[0].title, 'Snapshot identity');

    let etag = first.headers.etag;
    const unchanged = await fetchSidebar({ etag });
    assert.equal(unchanged.statusCode, 304);
    assert.equal(unchanged.body, '');
    assert.equal(unchanged.headers.etag, etag);

    const representationChanges = [
      ['participants', () => threadStore.addParticipants(thread.id, ['opus5'])],
      ['unread', () => (unreadCount = 2)],
      ['mention', () => (hasUserMention = true)],
      ['working', () => (presence = { status: 'working', cats: ['opus5'], activeSince: 10 })],
      ['done', () => (presence = { status: 'done', cats: ['opus5'] })],
      ['error', () => (presence = { status: 'error', cats: ['opus5'] })],
      ['pin', () => threadStore.updatePin(thread.id, true)],
      ['title', () => threadStore.updateTitle(thread.id, 'Renamed snapshot')],
      ['label', () => threadStore.updateLabels(thread.id, ['needs-me'])],
      ['preferred cats', () => threadStore.updatePreferredCats(thread.id, ['codex-sol', 'opus5'])],
    ];

    for (const [field, mutate] of representationChanges) {
      mutate();
      const changed = await fetchSidebar({ etag });
      assert.equal(changed.statusCode, 200, `${field} must invalidate the prior full-snapshot ETag`);
      assert.notEqual(changed.headers.etag, etag, `${field} must produce a new representation identity`);
      etag = changed.headers.etag;
    }
  });
});
