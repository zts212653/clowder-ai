import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSidebarCompositionTimer } from '../src/routes/sidebar-snapshot-http.js';
import { unreadProjectionFixture } from './helpers/unread-projection-cost-fixture.js';

const target = process.env.CAT_CAFE_READ_COST_TARGET === 'dist' ? 'dist' : 'src';
const { projectRedisUnreadSummaries } = await import(
  `../${target}/domains/cats/services/stores/redis/redis-unread-summary-projection.js`
);

test('unread counts fold each metadata batch without fetching ordinary message thread IDs or extra payloads', async () => {
  const fixture = unreadProjectionFixture(5000);
  const result = await projectRedisUnreadSummaries(fixture.redis, fixture.cursors, 'owner');
  assert.deepEqual(result, [{ threadId: 'reader-cost', unreadCount: 5000, hasUserMention: true }]);
  const stats = fixture.stats();
  assert.equal(stats.batches, 5);
  assert.equal(stats.foldedRows, 5000);
  assert.deepEqual(stats.foldedBeforeBatch, [0, 1000, 2000, 3000, 4000]);
  assert.equal(stats.outstandingRows, 0);
  assert(stats.maxOutstandingRows <= 1000);
  assert.equal(stats.extraBytesRead, 0);
  assert.equal(stats.threadIdReads, 0);
});

for (const [storedThreadId, unreadCount] of [
  ['reader-cost', 1],
  ['different-thread', 0],
] as const) {
  test(`Hold Ball unread checks the stored thread ID ${storedThreadId}`, async () => {
    const fixture = unreadProjectionFixture(1, undefined, undefined, [
      {
        catId: '',
        from: JSON.stringify({ kind: 'system', service: 'hold-ball' }),
        source: JSON.stringify({
          connector: 'hold-ball',
          label: 'Hold Ball result',
          icon: 'ball',
          meta: { managedHold: true, taskId: 'task', threadId: 'reader-cost', catId: 'opus' },
        }),
        threadId: storedThreadId,
        mentionsUser: '0',
      },
    ]);
    assert.deepEqual(await projectRedisUnreadSummaries(fixture.redis, fixture.cursors, 'owner'), [
      { threadId: 'reader-cost', unreadCount, hasUserMention: false },
    ]);
    assert(fixture.stats().extraBytesRead > 0);
  });
}

test('the sidebar timer accumulates unread metadata and fold durations across batches', async (t) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => ++clock);
  const fixture = unreadProjectionFixture(2001);
  const timer = createSidebarCompositionTimer();
  const result = await timer.measureUnread('messageProjectionMs', () =>
    projectRedisUnreadSummaries(fixture.redis, fixture.cursors, 'owner', undefined, timer.measureUnread),
  );
  assert.deepEqual(result, [{ threadId: 'reader-cost', unreadCount: 2001, hasUserMention: true }]);
  assert.deepEqual(timer.unreadReadStages, {
    messageProjectionMs: 17,
    viewerAnchorMs: 1,
    messageRangeMs: 1,
    messageMetadataReadMs: 3,
    messageFoldMs: 3,
  });
});

test('a failed later unread batch rejects the whole summary rather than returning earlier partial counts', async () => {
  const fixture = unreadProjectionFixture(2001, 2);
  await assert.rejects(
    projectRedisUnreadSummaries(fixture.redis, fixture.cursors, 'owner'),
    /Unread hash pipeline returned no results/,
  );
});

test('canceling an unread read during a metadata batch skips all remaining batches', async () => {
  const controller = new AbortController();
  const fixture = unreadProjectionFixture(2500, undefined, (batch) => {
    if (batch === 1) controller.abort();
  });
  await assert.rejects(
    projectRedisUnreadSummaries(fixture.redis, fixture.cursors, 'owner', { signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(fixture.stats().batches, 1);
  assert.equal(fixture.stats().foldedRows, 0);
});

test('shared index membership retains each thread count while reading each payload once', async () => {
  const fixture = unreadProjectionFixture(2001);
  const cursor = fixture.cursors[0];
  assert(cursor);
  const cursors = [...fixture.cursors, { ...cursor, threadId: 'other-window' }];
  const result = await projectRedisUnreadSummaries(fixture.redis, cursors, 'owner');
  assert.deepEqual(result, [
    { threadId: 'reader-cost', unreadCount: 2001, hasUserMention: true },
    { threadId: 'other-window', unreadCount: 2001, hasUserMention: true },
  ]);
  assert.equal(fixture.stats().batches, 3);
  assert(fixture.stats().maxOutstandingRows <= 1000);
});

test('encoded visibility cursors do not reread their Redis positions', async () => {
  const fixture = unreadProjectionFixture(1);
  const cursor = { threadId: 'reader-cost', afterId: 'v2:0000000000000000:anchor' };
  assert.deepEqual(await projectRedisUnreadSummaries(fixture.redis, [cursor], 'owner'), [
    { threadId: 'reader-cost', unreadCount: 1, hasUserMention: true },
  ]);
  assert.equal(fixture.stats().positionReads, 0);
});

test('mixed visibility cursors still read the old cursor position', async () => {
  const fixture = unreadProjectionFixture(1);
  const legacy = fixture.cursors[0];
  assert(legacy);
  const encoded = { threadId: 'encoded-window', afterId: 'v2:0000000000000000:anchor' };
  assert.deepEqual(await projectRedisUnreadSummaries(fixture.redis, [encoded, legacy], 'owner'), [
    { threadId: 'encoded-window', unreadCount: 1, hasUserMention: true },
    { threadId: 'reader-cost', unreadCount: 1, hasUserMention: true },
  ]);
  assert.equal(fixture.stats().positionReads, 2);
});
