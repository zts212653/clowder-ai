import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RecallEventReader, readRecallPageEvent } from '../src/routes/memory-recall-events.js';
import { type RecallTimelineReader, visibleRecallThreads } from '../src/routes/memory-recall-query.js';
import type { RecallStatsReader } from '../src/routes/memory-recall-stats.js';
import { recallFixture } from './memory-recall-fixture.js';

test('recall stats passes only revalidated owner thread IDs to the plugin', async () => {
  const queries: Parameters<RecallStatsReader>[0][] = [];
  const stats = [{ source: 'pull', surface: 'search', presented: 4, inspected: 2, used: 1 }];
  const f = await recallFixture(undefined, {
    readRecallStats: async (input) => {
      queries.push(input);
      return stats;
    },
  });
  try {
    f.indexed.push('other', 'deleted', 'missing', 'system', 'own');
    const url = '/api/memory/recall/stats?days=14';
    assert.equal((await f.app.inject({ url, headers: { 'x-test-session': 'other-owner' } })).statusCode, 403);
    assert.deepEqual(queries, []);
    const res = await f.app.inject({ url, headers: { 'x-test-session': 'owner' } });
    assert.equal(res.statusCode, 200, res.body);
    const { from, to, rows } = res.json();
    assert.deepEqual(rows, stats);
    assert.equal(to - from, 14 * 86400000);
    assert.deepEqual(queries, [{ from, to, threadIds: ['own', 'system'] }]);
  } finally {
    await f.close();
  }
});

test('recall pagination delegates only authorized threads and freezes the cursor window', async () => {
  const queries: Parameters<RecallTimelineReader>[0][] = [];
  const reads: Parameters<RecallEventReader>[0][] = [];
  const f: Awaited<ReturnType<typeof recallFixture>> = await recallFixture(undefined, {
    readRecallTimeline: async (input) => {
      queries.push(input);
      const ids = input.before ? ['older'] : ['newer', 'older'];
      return ids.map((id, index) => ({
        key: `recall:${id}`,
        at: input.to - (id === 'newer' ? 1 : 2) - index,
        thread_id: 'own',
        invocation_id: `inv-${id}`,
        cue_id: null,
        recall_id: id,
      }));
    },
    readRecallEvent: async (input) => {
      reads.push(input);
      return readRecallPageEvent(f.db, input.recallId, input.threadId) ?? null;
    },
  });
  try {
    f.indexed.push('other', 'deleted', 'system');
    f.recall('newer');
    f.recall('older', { timestamp: f.now - 2000 });
    const firstResponse = await f.get('?limit=1');
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const first = firstResponse.json();
    assert.equal(first.records[0].event.id, 'newer');
    const next = (await f.get(`?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
    assert.equal(next.records[0].event.id, 'older');
    assert.deepEqual(
      queries.map(({ threadIds, to, before }) => ({ threadIds, to, before })),
      [
        { threadIds: ['own', 'system'], to: first.to, before: undefined },
        { threadIds: ['own', 'system'], to: first.to, before: { at: first.to - 1, key: 'recall:newer' } },
      ],
    );
    assert.deepEqual(reads, [
      { recallId: 'newer', threadId: 'own' },
      { recallId: 'older', threadId: 'own' },
    ]);
  } finally {
    await f.close();
  }
});

test('recall uses the embedded ledger only while Host owns memory', async () => {
  let mode: 'embedded' | 'activating' | 'plugin' = 'embedded';
  const calls: string[] = [];
  const f = await recallFixture(undefined, {
    canReadEmbeddedRecall: () => mode === 'embedded',
    readRecallTimeline: async ({ to }) => {
      calls.push('timeline');
      if (mode === 'activating') throw new Error('memory_unavailable');
      return [
        {
          key: 'recall:plugin',
          at: to - 1,
          thread_id: 'own',
          invocation_id: 'inv-plugin',
          cue_id: null,
          recall_id: 'plugin',
        },
      ];
    },
    readRecallEvent: async () => {
      calls.push('event');
      return null; // The plugin did not return the row. The Host must not substitute its local copy.
    },
    readRecallStats: async () => {
      calls.push('stats');
      if (mode === 'activating') throw new Error('memory_unavailable');
      return [];
    },
  });
  const stats = () => f.app.inject({ url: '/api/memory/recall/stats?days=7', headers: { 'x-test-session': 'owner' } });
  try {
    f.recall('plugin');
    const local = await f.get();
    assert.equal(local.statusCode, 200);
    assert.equal(local.json().records[0].event.id, 'plugin');
    assert.equal((await stats()).json().rows[0].presented, 1);
    assert.deepEqual(calls, []);

    mode = 'activating';
    assert.equal((await f.get()).statusCode, 503);
    assert.equal((await stats()).statusCode, 503);
    mode = 'plugin';
    const active = await f.get();
    assert.equal(active.statusCode, 200);
    assert.equal(active.json().readStatus, 'partial');
    assert.deepEqual(active.json().records, []);
    assert.deepEqual((await stats()).json().rows, []);
    assert.deepEqual(calls, ['timeline', 'stats', 'timeline', 'event', 'stats']);

    mode = 'embedded';
    assert.equal((await f.get()).json().records[0].event.id, 'plugin');
  } finally {
    await f.close();
  }
});

test('recall document titles use the provider and thread labels retain owner checks', async () => {
  const anchors: string[] = [];
  const f = await recallFixture((readers) => {
    readers.readDocumentCandidate = async (anchor) => {
      anchors.push(anchor);
      return anchor === 'F042' ? { title: 'Public feature from plugin', kind: 'feature' } : null;
    };
  });
  try {
    const candidates = ['F042', 'thread-own', 'thread-other', 'private-collection'].map((anchor) => ({ anchor }));
    f.recall('docs', { candidates: JSON.stringify(candidates) });
    const response = await f.get();
    assert.equal(response.statusCode, 200, response.body);
    const results = response.json().records[0].event.results;
    assert.deepEqual(
      results.map(({ title, href }: { title: string; href: string | null }) => [title, href]),
      [
        ['Public feature from plugin', '/memory/search?q=F042'],
        ['真实对话', '/thread/own'],
        ['', null],
        ['', null],
      ],
    );
    assert.deepEqual(anchors, ['F042', 'private-collection']);
  } finally {
    await f.close();
  }
});

test('recall batches canonical thread reads without recovering missing or exposing stale owner entries', async () => {
  const ids = ['own', 'foreign', 'missing', 'deleted', 'system'];
  const row = (id: string, createdBy: string, deletedAt: number | null = null) => ({
    id,
    createdBy,
    title: id,
    deletedAt,
  });
  const calls: string[][] = [];
  const visible = await visibleRecallThreads('owner', {
    list: async () => [...ids, 'own'].map((id) => ({ id })),
    get: () => {
      throw new Error('unexpected per-thread read');
    },
    getMany: async (batch, options) => {
      calls.push([...batch]);
      assert.equal(options?.recoverMissing, false);
      return new Map([
        ['own', row('own', 'owner')],
        ['foreign', row('foreign', 'other')],
        ['missing', null],
        ['deleted', row('deleted', 'owner', 1)],
        ['system', row('system', 'system')],
      ]);
    },
  });
  assert.deepEqual(calls.flat(), ids);
  assert.deepEqual([...visible.keys()], ['own', 'system']);
});

test('selected window, source and cat use real ledger rows with both time bounds', async () => {
  const f = await recallFixture();
  try {
    f.recall('new');
    f.recall('old', { timestamp: f.now - 10 * 86400000 });
    f.recall('future', { timestamp: f.now + 60000 });
    f.recall('push', { source: 'push', cat: 'kimi' });
    const body = (await f.get('?days=7')).json();
    assert.equal(body.days, 7);
    assert.equal(body.records.length, 2);
    assert.deepEqual(
      (await f.get('?days=14&source=pull'))
        .json()
        .records.map((row: { event: { id: string } }) => row.event.id)
        .sort(),
      ['new', 'old'],
    );
    assert.deepEqual(
      (await f.get('?source=push&catId=kimi')).json().records.map((row: { event: { id: string } }) => row.event.id),
      ['push'],
    );
    assert.equal((await f.get('?catId=sonnet')).json().records.length, 1);
  } finally {
    await f.close();
  }
});

test('owner session is required and all malformed filters fail closed', async () => {
  const f = await recallFixture();
  try {
    for (const path of ['/api/memory/recall', '/api/memory/recall/stats']) {
      assert.equal((await f.app.inject({ url: path })).statusCode, 401);
      assert.equal((await f.app.inject({ url: path, headers: { 'x-cat-cafe-user': 'owner' } })).statusCode, 401);
      assert.equal((await f.app.inject({ url: path, headers: { 'x-test-session': 'other-owner' } })).statusCode, 403);
    }
    for (const query of ['days=8', 'source=other', 'limit=0', 'limit=101', 'catId=', 'threadId=', 'cursor=garbage'])
      assert.equal((await f.get(`?${query}`)).statusCode, 400, query);
  } finally {
    await f.close();
  }
});

test('thread event pagination reads the complete time range and binds its cursor to the selected thread', async () => {
  const f = await recallFixture();
  try {
    f.indexed.push('system', 'other', 'deleted');
    f.recall('new');
    for (const id of ['old-a', 'old-b']) f.recall(id, { timestamp: f.now - 100 * 86400000 });
    f.recall('other-thread', { thread: 'system' });
    f.recall('foreign', { thread: 'other' });
    f.recall('deleted', { thread: 'deleted' });
    const first = (await f.get('?days=0&threadId=own&limit=1')).json();
    assert.equal(first.from, 0);
    assert.equal(first.days, 0);
    assert.equal(first.records[0].event.id, 'new');
    const second = (await f.get(`?days=0&threadId=own&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
    assert.equal(second.records[0].event.id, 'old-b');
    const third = (await f.get(`?days=0&threadId=own&limit=1&cursor=${encodeURIComponent(second.nextCursor)}`)).json();
    assert.equal(third.records[0].event.id, 'old-a');
    assert.equal(third.nextCursor, null);
    assert.equal(
      (await f.get(`?days=0&threadId=system&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).statusCode,
      400,
    );
    assert.equal((await f.get('?days=0&threadId=other')).json().records.length, 0);
    assert.equal((await f.get('?days=0&threadId=deleted')).json().records.length, 0);
    assert.equal(
      (await f.app.inject({ url: '/api/memory/recall/stats?days=0', headers: { 'x-test-session': 'owner' } }))
        .statusCode,
      400,
    );
  } finally {
    await f.close();
  }
});

test('canonical thread revalidation excludes foreign, deleted and unindexed system data', async () => {
  const f = await recallFixture();
  try {
    f.indexed.push('other', 'deleted', 'missing', 'system', 'own');
    for (const thread of ['own', 'other', 'deleted', 'system', 'unindexed']) f.recall(`r-${thread}`, { thread });
    const response = await f.get();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response
        .json()
        .records.map((row: { threadId: string }) => row.threadId)
        .sort(),
      ['own', 'system'],
    );
    assert.equal(response.body.includes('秘密标题'), false);
    assert.ok(f.replyReads.every((read) => read.owner === 'owner' && ['own', 'system'].includes(read.threadId)));
  } finally {
    await f.close();
  }
});

test('pagination freezes its upper bound, handles ties and rejects filter changes or tampering', async () => {
  const f = await recallFixture();
  try {
    for (const id of ['a', 'b', 'c']) f.recall(id);
    const first = (await f.get('?limit=1')).json();
    assert.equal(first.records[0].event.id, 'c');
    assert.ok(first.nextCursor);
    f.recall('later', { timestamp: first.to + 1 });
    const second = (await f.get(`?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
    assert.equal(second.records[0].event.id, 'b');
    assert.equal(second.to, first.to);
    const third = (await f.get(`?limit=1&cursor=${encodeURIComponent(second.nextCursor)}`)).json();
    assert.equal(third.records[0].event.id, 'a');
    assert.equal(third.nextCursor, null);
    for (const query of [
      `days=14&cursor=${first.nextCursor}`,
      `source=push&cursor=${first.nextCursor}`,
      `catId=kimi&cursor=${first.nextCursor}`,
      `cursor=x${first.nextCursor}`,
    ])
      assert.equal((await f.get(`?${query}`)).statusCode, 400);
  } finally {
    await f.close();
  }
});

test('malformed rows and unavailable reply readers yield partial, never false empty', async () => {
  const f = await recallFixture((readers) => {
    readers.messageStore = undefined;
  });
  try {
    f.recall('good');
    f.recall('malformed', { candidates: '{}' });
    const body = (await f.get()).json();
    assert.equal(body.readStatus, 'partial');
    assert.equal(body.records.length, 1);
    f.db.prepare('DELETE FROM recall_events WHERE recall_id = ?').run('good');
    const partialEmpty = (await f.get()).json();
    assert.equal(partialEmpty.readStatus, 'partial');
    assert.equal(partialEmpty.records.length, 0);
    f.db.prepare('DELETE FROM recall_events').run();
    assert.equal((await f.get()).json().readStatus, 'ready');
  } finally {
    await f.close();
  }
});

test('the recall page uses the store reply projection and preserves its continuation boundary', async () => {
  const replyReads: { threadId: string; owner: string; limit: number | undefined }[] = [];
  const f = await recallFixture((readers) => {
    assert.ok(readers.messageStore);
    readers.messageStore.getThreadReplyProjection = async (threadId, owner, limit) => {
      replyReads.push({ threadId, owner, limit });
      return [
        {
          id: 'oldest',
          timestamp: 2000,
          timelineOrderAt: 1000,
          catId: 'sonnet',
          extra: { stream: { invocationId: 'parent', turnInvocationId: 'turn' } },
        },
        ...Array.from({ length: 499 }, (_, index) => ({ id: `message-${index}`, timestamp: 2001 + index })),
      ];
    };
  });
  try {
    f.recall('latest');
    const response = await f.get('?limit=1');
    assert.equal(response.statusCode, 200, response.body);
    const page = response.json();
    assert.equal(page.readStatus, 'ready');
    assert.deepEqual(replyReads, [{ threadId: 'own', owner: 'owner', limit: 500 }]);
    assert.deepEqual(f.replyReads, []);
    assert.deepEqual(page.replies, [
      {
        threadId: 'own',
        messageId: 'oldest',
        catId: 'sonnet',
        invocationId: 'turn',
        parentInvocationId: 'parent',
        timestamp: 2000,
      },
    ]);
    assert.deepEqual(page.replyCursors, { own: { timestamp: 1000, messageId: 'oldest' } });
  } finally {
    await f.close();
  }
});

test('missing root readers return unavailable, and reply projection contains coordinates only', async () => {
  const missing = await recallFixture((readers) => {
    readers.threadStore = undefined;
  });
  try {
    assert.equal((await missing.get()).statusCode, 503);
  } finally {
    await missing.close();
  }
  const f = await recallFixture();
  try {
    f.recall('good');
    f.replies.set('own', [
      {
        id: 'reply',
        catId: 'sonnet',
        timestamp: f.now,
        extra: { stream: { invocationId: 'parent', turnInvocationId: 'child' } },
      },
      {
        id: 'explicit-post',
        catId: 'sonnet',
        timestamp: f.now,
        extra: { isExplicitPost: true, stream: { invocationId: 'parent' } },
      },
    ]);
    const body = (await f.get()).json();
    assert.deepEqual(body.replies, [
      {
        threadId: 'own',
        messageId: 'reply',
        catId: 'sonnet',
        timestamp: f.now,
        invocationId: 'child',
        parentInvocationId: 'parent',
      },
    ]);
    assert.deepEqual(Object.keys(body.replies[0]).sort(), [
      'catId',
      'invocationId',
      'messageId',
      'parentInvocationId',
      'threadId',
      'timestamp',
    ]);
  } finally {
    await f.close();
  }
});

test('window stats retain ledger units and exclude stale index entries and future timestamps', async () => {
  const f = await recallFixture();
  try {
    f.indexed.push('other', 'deleted');
    f.recall('own', { inspected: 1 });
    f.recall('push', { source: 'push' });
    f.recall('old', { timestamp: f.now - 10 * 86400000 });
    f.recall('future', { timestamp: f.now + 60000 });
    f.recall('foreign', { thread: 'other' });
    f.recall('deleted', { thread: 'deleted' });
    const read = (days: number) =>
      f.app.inject({ url: `/api/memory/recall/stats?days=${days}`, headers: { 'x-test-session': 'owner' } });
    const body = (await read(7)).json();
    assert.equal(body.rows.find((row: { source: string }) => row.source === 'pull').presented, 1);
    assert.equal(body.rows.find((row: { source: string }) => row.source === 'pull').inspected, 1);
    assert.equal(body.rows.find((row: { source: string }) => row.source === 'push').presented, 1);
    assert.equal((await read(14)).json().rows.find((row: { source: string }) => row.source === 'pull').presented, 2);
    assert.equal((await read(8)).statusCode, 400);
  } finally {
    await f.close();
  }
});
