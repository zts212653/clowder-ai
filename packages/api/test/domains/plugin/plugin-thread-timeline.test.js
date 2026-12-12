import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createPluginThreadHost } from '../../../dist/domains/plugin/host-surface/plugin-thread-host.js';

const userId = 'fixture-owner';
const otherUser = 'other-owner';
const pluginInstanceId = 'timeline-fixture';

function fixture() {
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const thread = threadStore.create(userId, 'Owner timeline');
  const foreign = threadStore.create(otherUser, 'Foreign title');
  const host = createPluginThreadHost({
    threadStore,
    messageStore,
    pluginId: 'dev.fixture',
    pluginInstanceId,
    ownerUserId: userId,
    projectPath: '',
    threadDeepLinkUrl: (id) => id,
  });
  const append = (threadId, timestamp, content, fields = {}) =>
    messageStore.append({
      threadId,
      userId,
      timestamp,
      content,
      mentions: [],
      from: { kind: 'user', userId },
      ...fields,
    });
  const withAuthority = (body, overrides = {}, instance = pluginInstanceId) =>
    withPluginCallContext(
      instance,
      {
        userId,
        catId: 'user',
        threadId: thread.id,
        invocationId: 'fixture-read',
        conversationRead: { threadId: thread.id },
        async assertCurrent() {},
        ...overrides,
      },
      body,
    );
  const exact = (threadId, ...messageIds) =>
    host.history(threadId, {
      kind: 'timeline',
      ...(messageIds.length ? { selection: { kind: 'exact', messageIds } } : {}),
    });
  return { thread, foreign, messageStore, host, append, withAuthority, exact };
}

const forbidden = { kind: 'timeline', access: 'forbidden' };

test('timeline selects only current caller-visible rows and keeps legacy history private', async () => {
  const f = fixture();
  const id = f.thread.id;
  const anchor = f.append(id, 100, 'public');
  const whispered = f.append(id, 110, 'owner and recipient only', { visibility: 'whisper', whisperTo: ['recipient'] });
  const deleted = f.append(id, 120, 'deleted');
  const queued = f.append(id, 130, 'queued owner input', { deliveryStatus: 'queued' });
  const foreign = f.append(f.foreign.id, 140, 'foreign content', {
    userId: otherUser,
    from: { kind: 'user', userId: otherUser },
  });
  assert.ok(f.messageStore.softDelete(deleted.id, userId));
  assert.deepEqual(await f.exact(id, whispered.id), forbidden);
  assert.deepEqual(await f.withAuthority(() => f.exact(id, whispered.id), {}, 'another-instance'), forbidden);
  assert.deepEqual(await f.withAuthority(() => f.exact(f.foreign.id), { conversationRead: {} }), forbidden);
  assert.deepEqual(await f.withAuthority(() => f.exact(id, anchor.id), { userId: otherUser }), forbidden);
  const ownerRead = await f.withAuthority(() =>
    f.exact(id, anchor.id, whispered.id, deleted.id, queued.id, foreign.id),
  );
  assert.equal(ownerRead.threadTitle, 'Owner timeline');
  assert.deepEqual(
    ownerRead.messages.map((row) => row && [row.messageId, row.content, row.publiclyQuotable]),
    [[anchor.id, 'public', true], [whispered.id, 'owner and recipient only', false], null, null, null],
  );
  assert.deepEqual(ownerRead.messages[0].attribution, { speaker: 'user' });
  assert.equal(ownerRead.messages[0].timelineOrderAt, 100);
  const readWhisper = () => f.exact(id, whispered.id);
  assert.equal((await f.withAuthority(readWhisper, { catId: 'recipient' })).messages[0]?.messageId, whispered.id);
  assert.deepEqual((await f.withAuthority(readWhisper, { catId: 'unlisted' })).messages, [null]);
  assert.deepEqual((await f.withAuthority(readWhisper, { catId: 'recipient', publicReply: true })).messages, [null]);
  assert.deepEqual((await f.host.history(id, { kind: 'inspect', messageId: whispered.id })).message, null);
  const following = () =>
    f.host.history(id, {
      kind: 'timeline',
      selection: {
        kind: 'following',
        afterMessageId: anchor.id,
        limit: 1,
      },
    });
  assert.equal((await f.withAuthority(following)).messages[0]?.messageId, whispered.id);
  assert.deepEqual((await f.withAuthority(following, { catId: 'unlisted' })).messages, [null]);
});

test('scoped timeline keeps shared default ownership and rechecks the active request after reads', async () => {
  const f = fixture();
  const mine = f.append('default', 100, 'mine');
  const foreign = f.append('default', 105, 'foreign owner', {
    userId: otherUser,
    from: { kind: 'user', userId: otherUser },
  });
  assert.deepEqual(await f.withAuthority(() => f.exact('default', mine.id)), forbidden);
  const sameThread = () => f.exact('default', mine.id, foreign.id);
  const allowed = await f.withAuthority(sameThread, { conversationRead: {} });
  assert.deepEqual(
    allowed.messages.map((row) => row?.messageId ?? null),
    [mine.id, null],
  );
  let checks = 0;
  await assert.rejects(
    f.withAuthority(sameThread, {
      conversationRead: {},
      async assertCurrent() {
        if (++checks === 2) throw new Error('revoked timeline grant');
      },
    }),
    /revoked timeline grant/,
  );
  await assert.rejects(
    f.withAuthority(() =>
      f.host.history(f.thread.id, {
        kind: 'timeline',
        selection: { kind: 'exact', messageIds: Array(17).fill(mine.id) },
      }),
    ),
    /16/,
  );
});

test('explicit search grants expose each authenticated owner only to their own live thread directory and rows', async () => {
  const f = fixture();
  const own = f.append(f.thread.id, 100, 'first owner');
  const other = f.append(f.foreign.id, 110, 'second owner', {
    userId: otherUser,
    from: { kind: 'user', userId: otherUser },
  });
  const ownScope = { conversationRead: { userId } };
  const otherScope = { userId: otherUser, conversationRead: { userId: otherUser } };
  const lists = (scope) => f.withAuthority(() => f.host.list({ limit: 50 }), scope);
  const firstList = await lists(ownScope);
  const secondList = await lists(otherScope);
  assert.ok(firstList.some(({ id }) => id === f.thread.id));
  assert.ok(!firstList.some(({ id }) => id === f.foreign.id));
  assert.ok(secondList.some(({ id }) => id === f.foreign.id));
  assert.ok(!secondList.some(({ id }) => id === f.thread.id));
  const readOther = () => f.exact(f.foreign.id, other.id, own.id);
  const admitted = await f.withAuthority(readOther, otherScope);
  assert.deepEqual(
    admitted.messages.map((message) => message?.content ?? null),
    ['second owner', null],
  );
  assert.deepEqual(await f.withAuthority(readOther, ownScope), forbidden);
  assert.deepEqual(await f.withAuthority(readOther, { userId: otherUser, conversationRead: {} }), forbidden);
  assert.deepEqual(await f.withAuthority(readOther, { userId: otherUser, conversationRead: { userId } }), forbidden);
  assert.deepEqual(await lists({ userId: otherUser, conversationRead: { userId } }), []);
  const targeted = await lists({
    ...otherScope,
    conversationRead: { ...otherScope.conversationRead, threadId: f.foreign.id },
  });
  assert.deepEqual(
    targeted.map(({ id }) => id),
    [f.foreign.id],
  );
  await assert.rejects(
    f.withAuthority(readOther, {
      ...otherScope,
      async assertCurrent() {
        throw new Error('revoked owner');
      },
    }),
    /revoked owner/,
  );
  assert.ok(f.messageStore.softDelete(other.id, otherUser));
  assert.deepEqual((await f.withAuthority(readOther, otherScope)).messages, [null, null]);
});
