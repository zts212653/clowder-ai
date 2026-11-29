// A forwarded Message Bundle persists only a summary label ("转发了 1 段引用 · 来自…").
// Every surface that hands that message to a cat must carry the forwarder-authorized
// projection instead, and a label-only surface must never count as delivery.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createCallbackContextFixture } from './helpers/callback-context-fixture.js';
import { adaptMessageStore } from './helpers/message-from-fixtures.js';

const { digestMessageBundleQuoteProjection } = await import(
  '../dist/domains/cats/services/context/MessageSelectionResolver.js'
);
const { assembleIncrementalContext } = await import('../dist/domains/cats/services/agents/routing/route-helpers.js');
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { DeliveryCursorStore } = await import('../dist/domains/cats/services/stores/ports/DeliveryCursorStore.js');

const SOURCE_THREAD_ID = 'bundle-source-thread';
const SOURCE_TITLE = '「学习」 来源线程';
const SOURCE_BODY = 'forwarded quote words live only in the source thread';
const QUOTE = 'forwarded quote words';
const LABEL = `转发了 1 段引用 · 来自「${SOURCE_TITLE}」`;

function createThreadStore() {
  const threads = new Map();
  const store = {
    threads,
    sourceFails: false,
    get: async (threadId) => {
      if (store.sourceFails && threadId === SOURCE_THREAD_ID) throw new Error('source store temporarily unavailable');
      return threads.get(threadId) ?? null;
    },
  };
  return store;
}

function seedSource(messages, userId) {
  return messages.append({
    userId,
    threadId: SOURCE_THREAD_ID,
    from: { kind: 'user', userId },
    content: SOURCE_BODY,
    mentions: [],
    timestamp: Date.now() - 60_000,
  });
}

function quoteCarrier(source) {
  return {
    v: 1,
    sourceThreadId: SOURCE_THREAD_ID,
    items: [
      {
        kind: 'quote',
        messageId: source.id,
        selectionStart: 0,
        selectionEnd: QUOTE.length,
        sourceProjectionVersion: 1,
        sourceProjectionSha256: digestMessageBundleQuoteProjection(source.content),
      },
    ],
  };
}

async function bundleFixture(t, { sourceOwner } = {}) {
  const threadStore = createThreadStore();
  const f = await createCallbackContextFixture(t, { threadStore, callbackOptions: { threadStore } });
  threadStore.threads.set(SOURCE_THREAD_ID, {
    id: SOURCE_THREAD_ID,
    title: SOURCE_TITLE,
    createdBy: sourceOwner ?? f.userId,
  });
  const source = seedSource(f.messages, f.userId);
  return { f, threadStore, source, carrier: quoteCarrier(source) };
}

function wholeMessageCarrier(source) {
  return { v: 1, sourceThreadId: SOURCE_THREAD_ID, items: [{ kind: 'message', messageId: source.id }] };
}

function bindAppendDispatcher(f) {
  const dispatch = mock.fn(async () => ({ accepted: true, handle: {} }));
  f.tracker.bindAgentClientActiveRunDispatcher(f.threadId, 'opus', {
    invocationId: f.auth.invocationId,
    capabilities: { append: true, steer: true },
    handle: { provider: 'anthropic', carrier: 'claude_agent_sdk' },
    dispatch,
  });
  return dispatch;
}

function assertCarriesForward(text, source) {
  assert.ok(text.includes(QUOTE), `forwarded quote must reach the cat: ${text}`);
  assert.ok(text.includes(SOURCE_THREAD_ID), 'source thread coordinate must reach the cat');
  assert.ok(text.includes(source.id), 'source message coordinate must reach the cat');
}

test('a bundle appended into a running turn hands over the forwarded quote, not only the label', async (t) => {
  const { f, source, carrier } = await bundleFixture(t);
  const admitted = await f.enqueue(
    LABEL,
    { targetCats: ['opus'] },
    { mentions: ['opus'], extra: { messageBundle: carrier } },
  );
  const dispatch = mock.fn(async () => ({ accepted: true, handle: {} }));
  assert.ok(
    f.tracker.bindAgentClientActiveRunDispatcher(f.threadId, 'opus', {
      invocationId: f.auth.invocationId,
      capabilities: { append: true, steer: true },
      handle: { provider: 'anthropic', carrier: 'claude_agent_sdk' },
      dispatch,
    }),
  );
  const result = await f.processor.appendExactEntry({
    threadId: f.threadId,
    userId: f.userId,
    entryId: admitted.entry.id,
    expectedQueueRevision: f.queue.snapshotRevision(f.threadId, f.userId),
    expectedRuns: [{ targetId: 'opus', invocationId: f.auth.invocationId, responseMessageId: f.response.id }],
  });
  assert.equal(result.outcome, 'appended', JSON.stringify(result));
  assert.equal(dispatch.mock.calls.length, 1);
  const handed = dispatch.mock.calls[0].arguments[0].text;
  assert.ok(handed.includes(LABEL));
  assertCarriesForward(handed, source);
});

test('an unreadable bundle is never appended as a bare label; it stays queued for its own turn', async (t) => {
  const { f, carrier } = await bundleFixture(t);
  const missing = { ...carrier, sourceThreadId: 'vanished-source-thread' };
  const admitted = await f.enqueue(
    LABEL,
    { targetCats: ['opus'] },
    { mentions: ['opus'], extra: { messageBundle: missing } },
  );
  const dispatch = mock.fn(async () => ({ accepted: true, handle: {} }));
  f.tracker.bindAgentClientActiveRunDispatcher(f.threadId, 'opus', {
    invocationId: f.auth.invocationId,
    capabilities: { append: true, steer: true },
    handle: { provider: 'anthropic', carrier: 'claude_agent_sdk' },
    dispatch,
  });
  const result = await f.processor.appendExactEntry({
    threadId: f.threadId,
    userId: f.userId,
    entryId: admitted.entry.id,
    expectedQueueRevision: f.queue.snapshotRevision(f.threadId, f.userId),
    expectedRuns: [{ targetId: 'opus', invocationId: f.auth.invocationId, responseMessageId: f.response.id }],
  });
  assert.deepEqual(result, { outcome: 'rejected', reason: 'append_unavailable' });
  assert.equal(dispatch.mock.calls.length, 0);
  assert.equal(f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id).status, 'queued');
});

test('get_message full returns the forwarded quote with its source coordinates', async (t) => {
  const { f, source, carrier } = await bundleFixture(t);
  const bundle = f.publish(LABEL, { mentions: ['opus'], extra: { messageBundle: carrier } });
  const response = await f.app.inject({
    method: 'GET',
    url: `/api/callbacks/get-message?messageId=${bundle.id}&mode=full`,
    headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
  });
  assert.equal(response.statusCode, 200, response.body);
  const { message } = response.json();
  assert.ok(message.content.startsWith(LABEL));
  assertCarriesForward(message.content, source);
  assert.equal(message.contentLength, message.content.length);
});

test('thread-context full carries the forwarded quote; anchor preview points to the drill', async (t) => {
  const { f, source, carrier } = await bundleFixture(t);
  const bundle = f.publish(LABEL, { mentions: ['opus'], extra: { messageBundle: carrier } });
  const full = await f.read();
  assert.equal(full.statusCode, 200, full.body);
  const fullItem = full.json().messages.find((message) => message.id === bundle.id);
  assertCarriesForward(fullItem.content, source);

  const anchor = await f.read({ responseMode: 'anchor' });
  assert.equal(anchor.statusCode, 200, anchor.body);
  const anchorItem = anchor.json().messages.find((message) => message.id === bundle.id);
  assert.ok(anchorItem.contentLength > LABEL.length, 'the label alone must not look like the whole body');
  assert.equal(anchorItem.truncated, true);
  assert.equal(anchorItem.drillDown.tool, 'cat_cafe_get_message');
});

test('a forward cannot widen source-thread authority for the reading cat', async (t) => {
  const { f, carrier } = await bundleFixture(t, { sourceOwner: 'someone-else' });
  const bundle = f.publish(LABEL, { mentions: ['opus'], extra: { messageBundle: carrier } });
  const response = await f.app.inject({
    method: 'GET',
    url: `/api/callbacks/get-message?messageId=${bundle.id}&mode=full`,
    headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
  });
  assert.equal(response.statusCode, 200, response.body);
  const { content } = response.json().message;
  assert.equal(content.includes(QUOTE), false, 'an unreadable source must not leak through the forward');
  assert.ok(content.includes('unavailable'), 'the cat is told the forward is unreadable, not shown a bare label');
});

test('history shows a bundle label with a drill pointer but never counts it as delivered', async () => {
  const messageStore = adaptMessageStore(new MessageStore());
  const userId = 'user-1';
  const threadId = 'thread-1';
  const source = seedSource(messageStore, userId);
  const bundle = messageStore.append({
    threadId,
    userId,
    catId: null,
    content: LABEL,
    mentions: ['opus'],
    timestamp: Date.now() - 1_000,
    extra: { messageBundle: quoteCarrier(source) },
  });
  const plain = messageStore.append({
    threadId,
    userId,
    catId: null,
    content: 'a plain follow-up',
    mentions: ['opus'],
    timestamp: Date.now(),
  });
  const deps = {
    services: {},
    invocationDeps: { threadStore: null },
    messageStore,
    deliveryCursorStore: new DeliveryCursorStore(),
  };
  const result = await assembleIncrementalContext(deps, userId, threadId, 'opus', plain.id, 'debug', {
    effectiveMaxContextTokens: 500_000,
  });
  assert.ok(result.projectedMessageIds.includes(bundle.id));
  assert.equal(result.exposedMessageIds.includes(bundle.id), false, 'a summary label is not the forwarded body');
  assert.ok(result.exposedMessageIds.includes(plain.id));
  assert.ok(result.contextText.includes(`messageId: ${JSON.stringify(bundle.id)}`), 'history points to the drill');
});

// Review #7502 R1: every fallible projection must finish before a full read claims the wake.
test('a full get_message whose bundle source fails keeps the wake pending, then reads it once the source recovers', async (t) => {
  const { f, threadStore, source } = await bundleFixture(t);
  const admitted = await f.enqueue(
    LABEL,
    { targetCats: ['opus'] },
    { mentions: ['opus'], extra: { messageBundle: wholeMessageCarrier(source) } },
  );
  const drill = () =>
    f.app.inject({
      method: 'GET',
      url: `/api/callbacks/get-message?messageId=${admitted.message.id}&mode=full`,
      headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
    });
  threadStore.sourceFails = true;
  const failed = await drill();
  assert.ok(failed.statusCode >= 500, failed.body);
  assert.equal(failed.body.includes(SOURCE_BODY), false);
  assert.equal(f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id)?.status, 'queued');

  threadStore.sourceFails = false;
  const recovered = await drill();
  assert.equal(recovered.statusCode, 200, recovered.body);
  assert.ok(recovered.json().message.content.includes(SOURCE_BODY));
  assert.equal(
    f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id),
    null,
    'the exposed body now owns the wake',
  );
});

// Review #7502 R1: one read resolves every same-source bundle from a single source snapshot.
test('a thread-context read reuses one source snapshot for every bundle from that source', async (t) => {
  const { f, source } = await bundleFixture(t);
  for (let index = 0; index < 10; index++) {
    f.publish(`${LABEL} #${index}`, { extra: { messageBundle: wholeMessageCarrier(source) } });
  }
  const readTimeline = f.messages.getByThreadAfter.bind(f.messages);
  let sourceTimelineReads = 0;
  f.messages.getByThreadAfter = (...args) => {
    if (args[0] === SOURCE_THREAD_ID) sourceTimelineReads++;
    return readTimeline(...args);
  };
  const response = await f.read({ responseMode: 'anchor', limit: '20' });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(sourceTimelineReads, 1);
  const next = await f.read({ responseMode: 'anchor', limit: '20' });
  assert.equal(next.statusCode, 200, next.body);
  assert.equal(sourceTimelineReads, 2, 'the snapshot lives only for one request');
});

test('a bundle whose source read throws is not appended; it stays queued for its own turn', async (t) => {
  const { f, threadStore, carrier } = await bundleFixture(t);
  const admitted = await f.enqueue(
    LABEL,
    { targetCats: ['opus'] },
    { mentions: ['opus'], extra: { messageBundle: carrier } },
  );
  const dispatch = bindAppendDispatcher(f);
  threadStore.sourceFails = true;
  const result = await f.processor.appendExactEntry({
    threadId: f.threadId,
    userId: f.userId,
    entryId: admitted.entry.id,
    expectedQueueRevision: f.queue.snapshotRevision(f.threadId, f.userId),
    expectedRuns: [{ targetId: 'opus', invocationId: f.auth.invocationId, responseMessageId: f.response.id }],
  });
  assert.equal(result.outcome, 'rejected', JSON.stringify(result));
  assert.equal(dispatch.mock.calls.length, 0);
  assert.equal(f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id)?.status, 'queued');
});

test('an unresolvable bundle falls back from automatic Append once and never loops on the same run', async (t) => {
  const { f, carrier } = await bundleFixture(t);
  const admitted = await f.enqueue(
    LABEL,
    { targetCats: ['opus'] },
    { mentions: ['opus'], extra: { messageBundle: { ...carrier, sourceThreadId: 'vanished-source-thread' } } },
  );
  const dispatch = bindAppendDispatcher(f);
  await f.processor.requestDrain(f.threadId);
  const entry = f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id);
  assert.equal(entry.status, 'queued');
  assert.equal(typeof entry.delivery.authorIntentByTarget.opus.fallbackAt, 'number');
  await f.processor.requestDrain(f.threadId);
  assert.equal(dispatch.mock.calls.length, 0);
  assert.equal(f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id).status, 'queued');
});

// Review #7502 R1b: an unavailable forward stays visible but is never full-read evidence.
for (const surface of ['get-message', 'thread-context']) {
  test(`${surface}: a forward whose source was deleted shows unavailable and keeps the wake pending`, async (t) => {
    const { f, source } = await bundleFixture(t);
    const admitted = await f.enqueue(
      LABEL,
      { targetCats: ['opus'] },
      { mentions: ['opus'], extra: { messageBundle: wholeMessageCarrier(source) } },
    );
    assert.ok((await f.messages.softDelete(source.id, f.userId)).deletedAt);
    const response =
      surface === 'thread-context'
        ? await f.read()
        : await f.app.inject({
            method: 'GET',
            url: `/api/callbacks/get-message?messageId=${admitted.message.id}&mode=full`,
            headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
          });
    assert.equal(response.statusCode, 200, response.body);
    const payload = response.json();
    const item = payload.message ?? payload.messages.find((message) => message.id === admitted.message.id);
    assert.ok(item.content.includes('[Message Bundle unavailable]'));
    assert.equal(item.sourceUnavailableReason, 'message_bundle_all_unavailable');
    assert.equal(item.content.includes(SOURCE_BODY), false);
    assert.equal(f.queue.getEntrySnapshot(f.threadId, f.userId, admitted.entry.id)?.status, 'queued');
  });
}
