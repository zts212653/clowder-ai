import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemorySourceHost } from '../../../dist/domains/plugin/host-surface/memory/memory-source-host.js';

test('message availability is status-only and respects exact owner scope in the shared default thread', async () => {
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const threadId = 'default';
  const userId = 'second-owner';
  const pluginInstanceId = 'memory-fixture';
  const port = createMemorySourceHost({ threadStore, messageStore, pluginInstanceId, assertActivation() {} });
  const source = messageStore.append({
    from: { kind: 'user', userId },
    threadId,
    userId,
    content: 'synthetic source',
    mentions: [],
    timestamp: 100,
  });
  const pending = messageStore.append({
    from: { kind: 'user', userId },
    threadId,
    userId,
    content: 'still queued',
    mentions: [],
    timestamp: 101,
    deliveryStatus: 'queued',
  });
  const whisper = messageStore.append({
    from: { kind: 'user', userId },
    threadId,
    userId,
    content: 'private source',
    mentions: [],
    timestamp: 102,
    visibility: 'whisper',
    whisperTo: ['codex'],
  });
  const externalConnector = messageStore.append({
    from: { kind: 'external', connectorId: 'fixture' },
    threadId,
    userId,
    source: { connector: 'fixture', label: 'Fixture', icon: 'test' },
    content: 'external connector source',
    mentions: [],
    timestamp: 103,
  });
  const read = (messageId, closed = {}, mode) =>
    withPluginCallContext(
      pluginInstanceId,
      {
        userId,
        threadId,
        invocationId: 'read-fixture',
        catId: 'user',
        memoryPrivateOwnerAccess: true,
        assertCurrent: async () => {},
        ...closed,
      },
      () => port.messageAvailability(threadId, messageId, mode),
    );
  assert.equal(await read(source.id), 'available');
  assert.equal(await read(externalConnector.id), 'forbidden');
  assert.equal(await read(externalConnector.id, {}, { directUser: true }), 'forbidden');
  assert.ok(messageStore.softDelete(externalConnector.id, userId));
  assert.equal(await read(externalConnector.id), 'forbidden');
  assert.equal(await read(externalConnector.id, {}, { directUser: true }), 'missing');
  assert.equal(await read(source.id, {}, { directUser: true }), 'available');
  assert.equal(await read(whisper.id, {}, { directUser: true }), 'forbidden');
  assert.equal(await read(pending.id, {}, { directUser: true }), 'forbidden');
  assert.equal(await read('forgotten'), 'missing');
  assert.equal(await read(pending.id), 'forbidden');
  assert.equal(await read(whisper.id), 'forbidden');
  assert.equal(await read(source.id, { userId: 'first-owner' }), 'forbidden');
  assert.equal(await read(source.id, { memoryPrivateOwnerAccess: false }), 'forbidden');
  assert.equal(await read(source.id, { catId: 'codex' }), 'forbidden');
  assert.ok(messageStore.softDelete(source.id, userId));
  assert.equal(await read(source.id), 'missing');
  await assert.rejects(
    read(source.id, {
      assertCurrent: async () => {
        throw new Error('disabled');
      },
    }),
    /disabled/,
  );
});

test('publicReply preserves the historical Matter cat-visible source set for an authenticated browser owner', async () => {
  const owner = 'matter-owner';
  const pluginInstanceId = 'matter-public-context';
  const threadStore = new ThreadStore();
  const threadId = threadStore.create(owner, 'Matter source').id;
  const messageStore = new MessageStore();
  const append = (content, visibility, whisperTo) =>
    messageStore.append({
      from: { kind: 'user', userId: owner },
      userId: owner,
      threadId,
      content,
      visibility,
      whisperTo,
      timestamp: Date.now(),
      mentions: [],
    });
  const visible = append('public source', 'public');
  const toBookedCat = append('unrevealed source in active cat scope', 'whisper', ['codex']);
  const toAnotherCat = append('unrevealed source in other cat scope', 'whisper', ['sonnet']);
  const port = createMemorySourceHost({ threadStore, messageStore, pluginInstanceId, assertActivation() {} });
  const read = (catId, publicReply, messageId) =>
    withPluginCallContext(
      pluginInstanceId,
      {
        userId: owner,
        catId,
        threadId,
        invocationId: 'retained-matter-turn',
        publicReply,
        async assertCurrent() {},
      },
      () => port.readMessage(threadId, messageId),
    );

  // The existing Matter browser path would disclose even the second whisper without the carrier's publicReply flag.
  assert.ok(await read('user', false, toBookedCat.id));
  assert.ok(await read('user', false, toAnotherCat.id));
  for (const catId of ['user', 'codex']) {
    assert.equal((await read(catId, true, visible.id))?.content, 'public source');
    assert.equal(await read(catId, true, toBookedCat.id), null);
    assert.equal(await read(catId, true, toAnotherCat.id), null);
  }
  assert.equal(messageStore.revealWhispers(threadId, owner), 2);
  for (const catId of ['user', 'codex']) {
    assert.equal((await read(catId, true, toBookedCat.id))?.content, toBookedCat.content);
    assert.equal((await read(catId, true, toAnotherCat.id))?.content, toAnotherCat.content);
  }
});
