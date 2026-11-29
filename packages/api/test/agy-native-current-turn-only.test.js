import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverPublishedMessageReads } from '../dist/routes/callback-published-wake-coverage.js';
import { answer, input, result, runNative } from './helpers/agy-followup-fixture.js';
import { appendRecoveryFixture } from './helpers/append-recovery-fixture.js';

// A published cat-to-cat message can also reach the running cat through a full thread read.
// The Queue may therefore hand it only to the turn already open. These cases drive the real
// AgyNativeAgentService dispatcher through the automatic Queue entry; the scripted child never
// runs the PreInvocation hook, so every mailbox offer stays unclaimed.

const publicMessage = (content) =>
  appendRecoveryFixture(
    async () => {
      throw new Error('the stand-in dispatcher must never run');
    },
    {
      from: { kind: 'agent', catId: 'codex' },
      inputCompletionReceipt: true,
      messageDisposition: 'continue_current',
      content,
    },
  );

function bind(f, s) {
  f.releaseDispatcher();
  assert.ok(f.invocationTracker.bindAgentClientActiveRunDispatcher('thread', 'opus', s.dispatcher));
}

const automatic = (f) =>
  f.processor.tryAutoAppendExactEntry({
    threadId: 'thread',
    userId: 'owner',
    entryId: f.admission.entry.id,
    targetCatId: 'opus',
  });

const fullRead = (f) =>
  coverPublishedMessageReads(
    {
      invocationQueue: f.queue,
      messageStore: f.messageStore,
      queueProcessor: f.processor,
      turnExecutionStore: {
        get: async () => ({
          invocationId: 'turn',
          parentInvocationId: 'parent',
          threadId: 'thread',
          userId: 'owner',
          catId: 'opus',
          status: 'running',
        }),
      },
    },
    {
      threadId: 'thread',
      userId: 'owner',
      catId: 'opus',
      invocationId: 'turn',
      parentInvocationId: 'parent',
      messageIds: [f.admission.message.id],
    },
  );

const writes = (state) => state.writes.map((line) => JSON.parse(line).message.content[0].text);
const source = async (f) => (await f.messageStore.getById(f.admission.message.id)).lifecycle;
const queued = (f) => f.queue.list('thread', 'owner').map((entry) => entry.id);

test('a full-read public message whose offer was never claimed is not replayed as a later native turn', async () => {
  const f = await publicMessage('B: perform the operation once');
  await f.messageStore.markDelivered(f.admission.message.id, Date.now());
  const state = await runNative(
    async function* (s) {
      bind(f, s);
      yield input(0);
      assert.equal((await automatic(f)).outcome, 'appended');
      await fullRead(f);
      yield answer(1, 'A handled B through the full-body read.', 1);
      yield result('A done.');
    },
    { invocationId: 'turn' },
  );
  assert.deepEqual(writes(state), ['A'], 'B must not become a second executable input');
  assert.equal(state.messages.at(-1).errorCode, undefined, JSON.stringify(state.messages));
  const lifecycle = await source(f);
  assert.equal(lifecycle.dispatchRefs[0].inputRead.status, 'read');
  assert.equal(
    lifecycle.appendFailures[0].acceptance,
    'incomplete',
    'a read is neither completion nor a reason to replay',
  );
  assert.deepEqual(queued(f), [], 'read input with unknown effects is not requeued automatically');
});

test('an unread public message whose offer was never claimed returns to the Queue instead of a later native turn', async () => {
  const f = await publicMessage('B: perform the operation once');
  await f.messageStore.markDelivered(f.admission.message.id, Date.now());
  const state = await runNative(
    async function* (s) {
      bind(f, s);
      yield input(0);
      assert.equal((await automatic(f)).outcome, 'appended');
      yield answer(1, 'A done without seeing B.', 1);
      yield result('A done.');
    },
    { invocationId: 'turn' },
  );
  assert.deepEqual(writes(state), ['A']);
  assert.equal(state.messages.at(-1).errorCode, undefined, JSON.stringify(state.messages));
  const lifecycle = await source(f);
  assert.equal(lifecycle.appendFailures[0].acceptance, 'not_accepted');
  assert.deepEqual(queued(f), [f.admission.entry.id], 'the message is kept for a fresh turn, not lost');
});

test('a public message arriving between internal turns is not written behind the next turn', async () => {
  const f = await publicMessage('C: perform the operation once');
  await f.messageStore.markDelivered(f.admission.message.id, Date.now());
  let arrival;
  const state = await runNative(
    async function* (s) {
      bind(f, s);
      yield input(0);
      // B is an accepted user input that the hook never claimed; it takes its own internal turn.
      assert.equal(
        (
          await s.dispatcher.dispatch(
            { text: 'B', messageIds: ['user-B'], deliveryId: 'user-B' },
            { expectedInvocationId: 'turn', force: false },
          )
        ).accepted,
        true,
      );
      yield answer(1, 'A done.', 1);
      yield result('A done.');
      arrival = await automatic(f);
      yield input(2);
      yield answer(3, 'B done.', 1);
      yield result('B done.', 2);
    },
    { invocationId: 'turn' },
  );
  assert.deepEqual(writes(state), ['A', 'B'], 'C must not wait in stdin behind the running B turn');
  assert.equal(state.messages.at(-1).errorCode, undefined, JSON.stringify(state.messages));
  assert.equal(arrival.outcome, 'rejected', JSON.stringify(arrival));
  assert.equal((await source(f)).appendFailures[0].acceptance, 'not_accepted');
  assert.deepEqual(queued(f), [f.admission.entry.id], 'the message is kept for a fresh turn, not lost');
});
