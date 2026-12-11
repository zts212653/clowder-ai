import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createPluginOwnerMessageWindow } from '../../../dist/domains/plugin/host-surface/conversation/plugin-owner-message-window.js';

function fixture() {
  const ownerUserId = 'owner';
  const pluginInstanceId = 'message-window-plugin';
  const threads = new ThreadStore();
  const messages = new MessageStore();
  const current = threads.create(ownerUserId, 'Current');
  const append = (thread, timestamp, content, overrides = {}) =>
    messages.append({
      userId: ownerUserId,
      threadId: thread.id,
      from: { kind: 'user', userId: ownerUserId },
      timestamp,
      content,
      mentions: [],
      ...overrides,
    });
  const source = append(current, 1_400, 'current');
  const request = { endMessageId: source.id, windowMs: 300 };
  const caller = {
    userId: ownerUserId,
    catId: 'opus',
    threadId: current.id,
    invocationId: 'invocation',
    ownerAuthProvenance: 'strict',
    originTriggerMessageId: source.id,
    conversationRead: { userId: ownerUserId, threadId: current.id },
    async assertCurrent() {},
  };
  const read = createPluginOwnerMessageWindow({
    pluginInstanceId,
    ownerUserId,
    ownerMessageWindowRead: true,
    threadStore: threads,
    messageStore: messages,
  });
  assert.ok(read);
  return {
    messages,
    threads,
    current,
    append,
    caller,
    read,
    request,
    source,
    call: (actor = caller, query = request) => withPluginCallContext(pluginInstanceId, actor, () => read(query)),
  };
}

test('the owner workspace window requires a Host grant even with other catalog read declarations', () => {
  const f = fixture();
  assert.equal(
    createPluginOwnerMessageWindow({
      pluginInstanceId: 'message-window-plugin',
      ownerUserId: 'owner',
      manifest: { sessionArchiveRead: true, messageAdmissionRead: true },
      threadStore: f.threads,
      messageStore: f.messages,
    }),
    undefined,
  );
});

test('owner window returns only delivered public owner input from accessible workspace threads', async () => {
  const f = fixture();
  const earlier = f.threads.create('owner', 'Earlier');
  const hidden = f.threads.create('owner', 'Private');
  const gate = f.threads.create('owner', 'Gate');
  const foreign = f.threads.create('someone-else', 'Foreign');
  f.threads.updateThreadMetadata(hidden.id, { v: 1, notes: { privacy: 'private' } });
  f.threads.updateThreadKind(gate.id, 'gate-keeping');
  const start = f.append(earlier, 1_100, 'first');
  f.append(earlier, 1_099, 'outside');
  f.append(earlier, 1_401, 'future');
  f.append(f.current, 1_199, 'whisper', { visibility: 'whisper', whisperTo: ['opus'] });
  f.append(f.current, 1_200, 'queued', { deliveryStatus: 'queued' });
  f.append(hidden, 1_300, 'private');
  f.append(gate, 1_310, 'gate');
  f.append(foreign, 1_320, 'not an accessible thread');
  f.append(f.current, 1_330, 'foreign author', {
    userId: 'someone-else',
    from: { kind: 'user', userId: 'someone-else' },
  });
  const seen = await f.call();
  assert.deepEqual(seen, {
    kind: 'complete',
    untilInclusive: 1_400,
    rows: [
      { id: start.id, threadId: earlier.id, occurredAt: 1_100, text: 'first' },
      { id: f.source.id, threadId: f.current.id, occurredAt: 1_400, text: 'current' },
    ],
  });
});

test('owner window fails closed on a different causal source, invalid scope, revocation, or partial source result', async () => {
  const f = fixture();
  const miss = { kind: 'not_available' };
  const sibling = f.threads.create('owner', 'Sibling');
  const earlier = f.append(sibling, 1_200, 'earlier');
  assert.deepEqual(await f.read(f.request), miss);
  assert.deepEqual(await f.call({ ...f.caller, userId: 'other' }), miss);
  assert.deepEqual(await f.call({ ...f.caller, ownerAuthProvenance: 'legacy_fallback' }), miss);
  assert.deepEqual(await f.call({ ...f.caller, readOnlyOpening: true }), miss);
  assert.deepEqual(await f.call({ ...f.caller, conversationRead: undefined }), miss);
  assert.deepEqual(await f.call({ ...f.caller, threadId: sibling.id }), miss);
  assert.deepEqual(await f.call(f.caller, { ...f.request, endMessageId: earlier.id }), miss);
  assert.deepEqual(await f.call(f.caller, { ...f.request, windowMs: Infinity }), miss);
  await assert.rejects(
    f.call({
      ...f.caller,
      async assertCurrent() {
        throw new Error('revoked');
      },
    }),
    /revoked/,
  );
  f.messages.listOwnerMessageWindowSlice = () => ({ messages: [], hasMore: true });
  const partial = createPluginOwnerMessageWindow({
    pluginInstanceId: 'message-window-plugin',
    ownerUserId: 'owner',
    ownerMessageWindowRead: true,
    threadStore: f.threads,
    messageStore: f.messages,
  });
  const result = await withPluginCallContext('message-window-plugin', f.caller, () => partial(f.request));
  assert.deepEqual(result, miss);
});

test('a second authenticated owner sees only their workspace window', async () => {
  const f = fixture();
  const actor = 'second-owner';
  const group = f.threads.create(actor, 'Second current');
  const history = f.threads.create(actor, 'Second history');
  const identity = { userId: actor, from: { kind: 'user', userId: actor } };
  const preceding = f.append(history, 1_190, 'second earlier', identity);
  const origin = f.append(group, 1_400, 'second current', identity);
  const context = {
    ...f.caller,
    userId: actor,
    threadId: group.id,
    originTriggerMessageId: origin.id,
    conversationRead: { userId: actor, threadId: group.id },
  };
  const result = await f.call(context, { endMessageId: origin.id, windowMs: 300 });
  assert.equal(result.kind, 'complete');
  assert.deepEqual(
    result.rows.map(({ id }) => id),
    [preceding.id, origin.id],
  );
});
