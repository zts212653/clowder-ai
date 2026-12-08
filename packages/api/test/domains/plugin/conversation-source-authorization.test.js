import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getRichBlockBuffer } from '../../../dist/domains/cats/services/agents/invocation/RichBlockBuffer.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { createMessagingDomain } from '../../../dist/domains/messaging/messaging-service.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemorySourceHost } from '../../../dist/domains/plugin/host-surface/memory/memory-source-host.js';

test('conversation reads follow the live subscription, owner and thread', async () => {
  const service = createMessagingDomain({ messageStore: new MessageStore() });
  const pluginInstanceId = 'reader';
  const { handleId } = await service.issueThreadHandle({
    pluginInstanceId,
    threadId: 'source-thread',
    userId: 'owner',
    scope: { canSubscribe: true },
  });
  const { subscriptionId } = await service.subscribe({ pluginInstanceId }, handleId);
  assert.equal(
    await service.canReadThreadThroughSubscription(pluginInstanceId, subscriptionId, 'owner', 'source-thread'),
    true,
  );
  assert.equal(
    await service.canReadThreadThroughSubscription('other-reader', subscriptionId, 'owner', 'source-thread'),
    false,
  );
  assert.equal(
    await service.canReadThreadThroughSubscription(pluginInstanceId, subscriptionId, 'other-owner', 'source-thread'),
    false,
  );
  assert.equal(
    await service.canReadThreadThroughSubscription(pluginInstanceId, subscriptionId, 'owner', 'other-thread'),
    false,
  );
  await service.revokeHandle(handleId);
  assert.equal(
    await service.canReadThreadThroughSubscription(pluginInstanceId, subscriptionId, 'owner', 'source-thread'),
    false,
  );
});

test('message discovery projects canonical public sources in the authenticated owner scope', async () => {
  const pluginInstanceId = 'reader';
  const messageStore = new MessageStore();
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'Sources');
  const otherThread = threadStore.create('other-owner', 'Other owner sources');
  const append = (target, content, extra = {}) =>
    messageStore.append({
      userId: target.createdBy,
      threadId: target.id,
      from: { kind: 'user', userId: target.createdBy },
      content,
      mentions: [],
      timestamp: 100,
      ...extra,
    });
  const trigger = append(thread, 'Find the canonical answer');
  const publicSource = append(thread, 'The canonical answer');
  const privateSource = append(thread, 'private canonical answer', { visibility: 'whisper', whisperTo: ['opus'] });
  const otherSource = append(otherThread, 'different owner answer');
  const port = createMemorySourceHost({ pluginInstanceId, messageStore, threadStore, assertActivation() {} });
  const candidate = (source, content = source.content) => ({
    docAnchor: source.id,
    passageId: 'p',
    messageId: source.id,
    threadId: source.threadId,
    content,
    match: 'lexical',
  });

  await assert.rejects(port.admitMessageSearch({}), /memory_source_access_denied/);
  await withPluginCallContext(
    pluginInstanceId,
    {
      catId: 'user',
      userId: 'owner',
      threadId: thread.id,
      invocationId: 'lookup',
      originTriggerMessageId: trigger.id,
      publicReply: true,
      assertCurrent: async () => {},
    },
    async () => {
      assert.deepEqual(await port.admitMessageSearch({ threadId: thread.id }), {
        threadIds: [thread.id],
        excludedSource: { threadId: thread.id, messageId: trigger.id },
      });
      await assert.rejects(port.admitMessageSearch({ threadId: otherThread.id }), /not accessible/);
      const [accepted, ...withheld] = await port.projectMessageSearchCandidates({
        query: 'canonical',
        candidates: [
          candidate(publicSource),
          candidate(publicSource, 'stale answer'),
          candidate(trigger),
          candidate(privateSource),
          candidate(otherSource),
        ],
      });
      assert.equal(accepted?.result.snippet.text, 'The canonical answer');
      assert.equal(accepted?.result.publiclyQuotable, true);
      assert.deepEqual(withheld, [null, null, null, null]);
    },
  );
});

test('Cue invocation access binds consumer cats to current exact owner, thread and parent', async () => {
  const pluginInstanceId = 'reader';
  const threadStore = new ThreadStore();
  const owned = threadStore.create('owner', 'Cue history');
  const other = threadStore.create('other', 'Foreign Cue history');
  const records = new Map([
    ['parent', { userId: 'owner', threadId: owned.id, targetCats: ['opus', 'codex'] }],
    ['foreign', { userId: 'other', threadId: owned.id, targetCats: ['codex'] }],
    ['different-thread', { userId: 'owner', threadId: other.id, targetCats: ['opus'] }],
  ]);
  const children = new Map([
    ['child', { userId: 'owner', threadId: owned.id, parentInvocationId: 'parent', catId: 'opus' }],
    ['invalid-child', { userId: 'owner', threadId: owned.id, parentInvocationId: 'different-thread', catId: 'opus' }],
  ]);
  let active = true;
  const port = createMemorySourceHost({
    pluginInstanceId,
    messageStore: new MessageStore(),
    threadStore,
    invocationReaders: {
      invocationRecordStore: { get: async (id) => records.get(id) ?? null },
      turnExecutionStore: { get: async (id) => children.get(id) ?? null },
    },
    assertActivation() {
      if (!active) throw new Error('activation revoked');
    },
  });
  const admit = (invocationId, threadId = owned.id) => port.admitCueInvocation({ threadId, invocationId });

  await assert.rejects(async () => admit('parent'), /memory_source_access_denied/);
  await withPluginCallContext(
    pluginInstanceId,
    { catId: 'user', userId: 'owner', threadId: owned.id, invocationId: 'lookup', assertCurrent: async () => {} },
    async () => {
      assert.deepEqual(await admit('parent'), { status: 200, consumerCatIds: ['opus', 'codex'] });
      assert.deepEqual(await admit('child'), { status: 200, consumerCatIds: ['opus'] });
      assert.equal((await admit('parent', other.id)).status, 403);
      assert.equal((await admit('parent', 'missing-thread')).status, 404);
      assert.equal((await admit('foreign')).status, 403);
      assert.equal((await admit('different-thread')).status, 404);
      assert.equal((await admit('invalid-child')).status, 409);
      records.delete('parent');
      assert.equal((await admit('child')).status, 404);
      active = false;
      await assert.rejects(admit('child'), /activation revoked/);
    },
  );
});

test('work preparation scope requires a live, strictly authenticated native action', async () => {
  const pluginInstanceId = 'reader';
  const messageStore = new MessageStore();
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'Prepare', 'fixture-project');
  let asserted = true;
  let epoch = 1;
  let scopeReads = 0;
  const port = createMemorySourceHost({
    pluginInstanceId,
    messageStore,
    threadStore,
    assertActivation() {},
    async readWorkPreparationScope(caller) {
      scopeReads++;
      assert.equal(caller.userId, 'owner');
      assert.equal(caller.threadId, thread.id);
      return { sourceMessageId: caller.a2aTriggerMessageId, contextEpoch: epoch, projectPath: thread.projectPath };
    },
  });
  const caller = {
    ownerAuthProvenance: 'strict',
    userId: 'owner',
    catId: 'opus',
    threadId: thread.id,
    invocationId: 'invocation',
    a2aTriggerMessageId: 'trigger',
    assertCurrent: async () => {
      if (!asserted) throw new Error('invocation retired');
    },
  };
  for (const scope of [
    caller,
    { ...caller, ownerAuthProvenance: 'unknown', nativeAction: { id: 'action' } },
    { ...caller, catId: 'user', nativeAction: { id: 'action' } },
  ]) {
    await withPluginCallContext(pluginInstanceId, scope, async () => {
      assert.equal(await port.currentWorkPreparationScope(), null);
    });
  }
  assert.equal(scopeReads, 0);
  await withPluginCallContext(pluginInstanceId, { ...caller, nativeAction: { id: 'action' } }, async () => {
    assert.deepEqual(await port.currentWorkPreparationScope(), {
      sourceMessageId: 'trigger',
      contextEpoch: 1,
      projectPath: 'fixture-project',
    });
    epoch++;
    assert.equal((await port.currentWorkPreparationScope()).contextEpoch, 2);
    asserted = false;
    await assert.rejects(port.currentWorkPreparationScope(), /invocation retired/);
  });
  assert.equal(scopeReads, 2);
});

test('work preparation navigates fresh public source text without exposing the trigger or whisper', async () => {
  const pluginInstanceId = 'reader';
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const thread = threadStore.create('owner', 'Eligible');
  const outside = threadStore.create('other-user', 'Outside');
  const append = (target, content, extra = {}) =>
    messageStore.append({
      userId: target.createdBy,
      threadId: target.id,
      from: { kind: 'user', userId: target.createdBy },
      content,
      mentions: [],
      timestamp: 100,
      ...extra,
    });
  const trigger = append(thread, 'Prepare the guide');
  const publicSource = append(thread, 'The original note');
  const hidden = append(thread, 'Only visible in a whisper', { visibility: 'whisper', whisperTo: ['opus'] });
  const foreign = append(outside, 'Foreign original note');
  let epoch = 1;
  let changeDuringRead = false;
  const port = createMemorySourceHost({
    pluginInstanceId,
    threadStore,
    messageStore,
    assertActivation() {},
    readWorkPreparationScope: async () => ({
      sourceMessageId: trigger.id,
      contextEpoch: changeDuringRead ? epoch++ : epoch,
    }),
  });
  const caller = {
    ownerAuthProvenance: 'strict',
    nativeAction: { id: 'test-action' },
    userId: 'owner',
    catId: 'opus',
    threadId: thread.id,
    invocationId: 'prepare',
    assertCurrent: async () => {},
  };
  await withPluginCallContext(pluginInstanceId, caller, async () => {
    const read = (message, contentRevision = 'previous-revision') =>
      port.readMessageNavigationSource({ threadId: message.threadId, messageId: message.id, contentRevision });
    const previous = await read(publicSource);
    assert.equal(previous.updated, true);
    assert.equal(previous.message.content, 'The original note');
    assert.equal((await read(publicSource, previous.target.contentRevision)).updated, false);
    assert.deepEqual(await Promise.all([read(trigger), read(hidden), read(foreign)]), [null, null, null]);
    changeDuringRead = true;
    assert.equal(await read(publicSource), null);
  });
});

test('Cue outcome sees an HTML widget only from the exact active callback invocation', async () => {
  const pluginInstanceId = 'reader';
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'Work result');
  const port = createMemorySourceHost({
    pluginInstanceId,
    threadStore,
    messageStore: new MessageStore(),
    assertActivation() {},
  });
  const caller = {
    ownerAuthProvenance: 'strict',
    nativeAction: { id: 'result-action' },
    userId: 'owner',
    catId: 'opus',
    threadId: thread.id,
    invocationId: 'work-result',
    assertCurrent: async () => {},
  };
  await withPluginCallContext(pluginInstanceId, caller, async () => {
    assert.equal(await port.hasAuthoredHtmlWidget(), false);
    getRichBlockBuffer().add(
      thread.id,
      'opus',
      { kind: 'html_widget', id: 'built', v: 1, html: '<p>Work</p>' },
      caller.invocationId,
    );
    assert.equal(await port.hasAuthoredHtmlWidget(), true);
  });
  for (const change of [{ invocationId: 'other' }, { catId: 'codex' }, { nativeAction: undefined }]) {
    await withPluginCallContext(pluginInstanceId, { ...caller, ...change }, async () => {
      assert.equal(await port.hasAuthoredHtmlWidget(), false);
    });
  }
});
