import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { InvocationQueue } = await import('../dist/domains/cats/services/agents/invocation/InvocationQueue.js');
const { InMemoryQueueLedgerStore } = await import(
  '../dist/domains/cats/services/agents/invocation/queue-ledger/InMemoryQueueLedgerStore.js'
);
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { createPublishingMessageStore } = await import('../dist/domains/messaging/publishing-message-store.js');
const { createMessagingStores } = await import('../dist/domains/messaging/stores/factory.js');

function message(idempotencyKey, content = idempotencyKey) {
  return {
    from: { kind: 'user', userId: 'owner-1' },
    userId: 'owner-1',
    content,
    mentions: ['opus', 'codex'],
    timestamp: 100,
    threadId: 'thread-admission',
    idempotencyKey,
    deliveryStatus: 'queued',
  };
}

function queueInput(idempotencyKey, content = idempotencyKey) {
  return {
    from: { kind: 'user', userId: 'owner-1' },
    threadId: 'thread-admission',
    userId: 'owner-1',
    kind: 'conversation_input',
    ownerAuthProvenance: 'strict',
    idempotencyKey,
    content,
    targetCats: ['opus', 'codex'],
    intent: 'execute',
  };
}

describe('ADR-043 atomic memory message + Queue admission', () => {
  it('keeps a host-reserved source identity through atomic admission and replay', async () => {
    const { generateSortableId } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const reservedId = generateSortableId(100);
    const ledger = new InMemoryQueueLedgerStore();
    const queue = new InvocationQueue(ledger);
    const messages = new MessageStore();
    const source = { ...message('reserved-source'), reservedId };
    const first = await queue.send(messages, source, queueInput('reserved-source'));
    assert.equal(first.outcome, 'enqueued');
    assert.equal(first.message.id, reservedId);
    assert.equal(first.entries[0].payload.messageId, reservedId);
    const replay = await queue.send(messages, source, queueInput('reserved-source'));
    assert.equal(replay.deduped, true);
    assert.equal(replay.message.id, reservedId);
    assert.equal((await ledger.list('thread-admission')).length, 1);
  });

  it('binds the single source row to the exact stored message and replays without duplication', async () => {
    const ledger = new InMemoryQueueLedgerStore();
    const queue = new InvocationQueue(ledger);
    const messages = new MessageStore();

    const first = await queue.send(messages, message('request-1'), queueInput('request-1'));
    assert.equal(first.outcome, 'enqueued');
    assert.equal(first.deduped, false);
    assert.equal(first.entries.length, 1);
    assert.ok(first.entries.every((entry) => entry.payload.messageId === first.message.id));
    assert.deepEqual(
      (await ledger.list('thread-admission')).map((entry) => [entry.payload.sourceRecordId, entry.payload.messageId]),
      [[first.message.id, first.message.id]],
    );

    const replay = await queue.send(messages, message('request-1'), queueInput('request-1'));
    assert.equal(replay.outcome, 'enqueued');
    assert.equal(replay.deduped, true);
    assert.equal(replay.message.id, first.message.id);
    assert.equal((await ledger.list('thread-admission')).length, 1);
  });

  it('publishes a queued user message only when it enters the visible timeline', async () => {
    const queue = new InvocationQueue(new InMemoryQueueLedgerStore());
    const { events } = createMessagingStores();
    const messages = createPublishingMessageStore(new MessageStore(), {
      events,
      onPublishFailure: (error) => assert.fail(error),
    });
    const input = 'work in the selected thread';
    const first = await queue.send(messages, message(input), queueInput(input));
    const replay = await queue.send(messages, message(input), queueInput(input));
    assert.equal(first.outcome, 'enqueued');
    assert.equal(replay.deduped, true);
    assert.deepEqual(await events.readAfter(first.message.threadId, 0, 50), []);
    const delivered = await Promise.all(
      [101, 102].map((timestamp) => messages.markDelivered(first.message.id, timestamp)),
    );
    assert.equal(delivered.filter((row) => row?.deliveryTransitioned).length, 1);
    assert.equal((await messages.markDelivered(first.message.id, 103))?.deliveryTransitioned, false);

    const published = await events.readAfter(first.message.threadId, 0, 50);
    assert.equal(published.length, 1);
    assert.equal(published[0].eventId, `ev_pub_${first.message.id}_1`);
    assert.equal(published[0].envelope.messageId, first.message.id);
    assert.deepEqual(published[0].envelope.actor, { kind: 'user', id: 'owner-1' });
    assert.equal(published[0].envelope.payload.elements[0].payload.text, input);

    const canceled = await queue.send(messages, message('withdrawn'), queueInput('withdrawn'));
    assert.equal(canceled.outcome, 'enqueued');
    await messages.markCanceled(canceled.message.id);
    await messages.markDelivered(canceled.message.id, 104);

    const whisper = await queue.send(
      messages,
      { ...message('private'), visibility: 'whisper', whisperTo: ['opus'] },
      { ...queueInput('private'), targetCats: ['opus'] },
    );
    assert.equal(whisper.outcome, 'enqueued');
    assert.equal((await messages.markDelivered(whisper.message.id, 105))?.deliveryTransitioned, true);
    assert.equal((await events.readAfter(first.message.threadId, 0, 50)).length, 1);
  });

  it('rejects capacity before persisting either the message or any fan-out row', async () => {
    const ledger = new InMemoryQueueLedgerStore();
    const queue = new InvocationQueue(ledger);
    const messages = new MessageStore();

    for (let index = 0; index < 5; index += 1) {
      const id = `fill-${index}`;
      assert.equal((await queue.send(messages, message(id), queueInput(id))).outcome, 'enqueued');
    }
    const rejected = await queue.send(messages, message('over-capacity'), queueInput('over-capacity'));
    assert.deepEqual(rejected, { outcome: 'full' });
    assert.equal(messages.getByIdempotencyKey('owner-1', 'thread-admission', 'over-capacity'), null);
    assert.equal((await ledger.list('thread-admission')).length, 5);
  });
});

it('common send keeps durable acceptance when its wake fails and registers observers before wake', async () => {
  const events = [];
  const messages = new MessageStore();
  const queue = new InvocationQueue(undefined, {
    onAdmitted: ({ message: source, entries }) => {
      events.push('wake');
      assert.ok(messages.getById(source.id));
      assert.equal(entries.length, 1);
      throw new Error('owned wake failure');
    },
  });
  const admitted = await queue.send(messages, message('observer-order'), {
    ...queueInput('observer-order'),
    onQueueEntriesAdmitted: () => events.push('observer'),
  });
  assert.equal(admitted.outcome, 'enqueued');
  assert.deepEqual(events, ['observer', 'wake']);
  assert.equal(queue.list('thread-admission', 'owner-1').length, 1);
});

it('an exact Live recipient cannot be replaced with a conversation fallback', async () => {
  const messages = new MessageStore();
  const queue = new InvocationQueue(undefined, { resolveTargets: async () => ['opus'] });
  await assert.rejects(
    () =>
      queue.send(messages, message('explicit-conflict'), {
        ...queueInput('explicit-conflict'),
        liveSessionId: 'exact-live-session',
        targetCats: ['codex'],
      }),
    /explicit targets cannot be rerouted/,
  );
  assert.equal(messages.getByIdempotencyKey('owner-1', 'thread-admission', 'explicit-conflict'), null);
  assert.equal(queue.list('thread-admission', 'owner-1').length, 0);
});

it('a failed atomic write does not consume the source identity or freeze a default policy', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { saveMessageDispositionPreference } = await import('../dist/config/user-preferences-store.js');
  const projectRoot = await mkdtemp(join(tmpdir(), 'f117-admission-failure-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const ledger = new InMemoryQueueLedgerStore();
  const enqueue = ledger.enqueueNow.bind(ledger);
  let fail = true;
  ledger.enqueueNow = (...args) => {
    if (fail) throw new Error('owned precommit failure');
    return enqueue(...args);
  };
  const messages = new MessageStore();
  const queue = new InvocationQueue(ledger, { projectRoot });
  await assert.rejects(
    () => queue.send(messages, message('recover-policy'), queueInput('recover-policy')),
    /owned precommit failure/,
  );
  assert.equal(messages.getByIdempotencyKey('owner-1', 'thread-admission', 'recover-policy'), null);
  assert.equal((await ledger.list('thread-admission')).length, 0);
  saveMessageDispositionPreference(projectRoot, { scope: 'global', disposition: 'continue_current' });
  fail = false;
  const recovered = await queue.send(messages, message('recover-policy'), queueInput('recover-policy'));
  assert.equal(recovered.deduped, false);
  assert.equal(recovered.entry.delivery.authorIntentByTarget.opus.requested, 'continue_current');
});
