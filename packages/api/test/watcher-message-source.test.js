import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isEligibleReplyParent } from '../dist/domains/cats/services/stores/visibility.js';
import { deliverWatcherPanelRound } from '../dist/domains/concierge/watcher/panel/watcher-panel-delivery.js';
import { CAT, OWNER, schedulerReadFixture } from './helpers/scheduler-read-fixture.js';

async function publish(f) {
  const delivery = await deliverWatcherPanelRound(
    { messages: f.messages, queue: f.queue, publish() {} },
    {
      roundId: `watcher-${f.thread.id}`,
      threadId: f.thread.id,
      userId: OWNER,
      workerCatId: CAT,
      members: [{ label: '甲', status: 'spoke', sentence: 'Look up the piano discussion.' }],
    },
    'strict',
  );
  const notice = f.messages.getById(delivery.messageId);
  f.dispatch(notice);
  return f.messages.getById(notice.id);
}

test('published watcher wake can search history and drill itself and its neighbor without becoming a public reply parent', async (t) => {
  const f = await schedulerReadFixture(t);
  const notice = await publish(f);
  const searched = await f.search(await f.auth(notice));
  assert.equal(searched.statusCode, 200, searched.body);
  assert.deepEqual(
    searched.json().results.map((row) => row.messageId),
    [f.answer.id],
  );
  const own = await f.read(notice, 'full', '&contextCount=3');
  assert.equal(own.statusCode, 200, own.body);
  const neighbor = await f.read(f.answer, 'full', '&contextCount=3');
  assert.equal(neighbor.statusCode, 200, neighbor.body);
  assert.ok(
    neighbor.json().context.some((row) => row.id === notice.id),
    neighbor.body,
  );
  assert.equal(
    isEligibleReplyParent(notice, { threadId: notice.threadId, viewer: { type: 'cat', catId: CAT } }),
    false,
  );
  const posted = await f.app.inject({
    method: 'POST',
    url: '/api/callbacks/post-message',
    headers: await f.auth(notice),
    payload: { content: 'Public response', mentions: [], replyTo: notice.id },
  });
  assert.equal(posted.statusCode, 200, posted.body);
  assert.equal(f.messages.getById(posted.json().messageId).replyTo, undefined);
});

test('watcher source is bound to its exact recipient and is revoked again before publication', async (t) => {
  const f = await schedulerReadFixture(t);
  const notice = await publish(f);
  const otherCat = await f.search(await f.auth(notice, OWNER, 'codex'));
  assert.equal(otherCat.statusCode, 403, otherCat.body);
  assert.equal(f.stats.reads, 0);
  f.setDuringSearch(() => f.messages.softDelete(notice.id, OWNER));
  const revoked = await f.search(await f.auth(notice));
  assert.equal(f.stats.reads, 1);
  assert.equal(revoked.statusCode, 403, revoked.body);
});

for (const [label, mutate] of [
  [
    'wrong tenant',
    (m) => {
      m.userId = 'other-owner';
    },
  ],
  [
    'wrong thread',
    (m) => {
      m.threadId = 'missing-thread';
    },
  ],
  [
    'wrong recipient',
    (m) => {
      m.mentions = ['codex'];
      m.extra.targetCats = ['codex'];
    },
  ],
  [
    'unpublished notice',
    (m) => {
      m.deliveryStatus = 'queued';
    },
  ],
  [
    'briefing',
    (m) => {
      m.origin = 'briefing';
    },
  ],
  [
    'recalled source',
    (m) => {
      m.recall = { recalledAt: 123 };
    },
  ],
  [
    'canceled source',
    (m) => {
      m.deliveryStatus = 'canceled';
    },
  ],
  [
    'fake producer',
    (m) => {
      m.from = { kind: 'system', service: 'other-producer' };
    },
  ],
  [
    'unrevealed foreign whisper',
    (m) => {
      m.visibility = 'whisper';
      m.whisperTo = ['codex'];
    },
  ],
]) {
  test(`watcher ${label} cannot authorize search, exact read or neighbor publication`, async (t) => {
    const f = await schedulerReadFixture(t);
    const notice = await publish(f);
    mutate(f.messages.getById(notice.id));
    const threadGet = f.threads.get.bind(f.threads);
    f.threads.get = (id) => {
      const thread = threadGet(id);
      return thread && { ...thread, thinkingMode: 'play' };
    };
    assert.equal((await f.search(await f.auth(notice))).statusCode, 403);
    assert.equal((await f.read(notice)).statusCode, 404);
    const neighbor = await f.read(f.answer, 'full', '&contextCount=3');
    assert.equal(neighbor.statusCode, 200, neighbor.body);
    assert.ok(!neighbor.json().context.some((row) => row.id === notice.id), neighbor.body);
  });
}
