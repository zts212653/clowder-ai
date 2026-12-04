/** A retired head must let the drain consider the next eligible entry for the same member. */
import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stopFixture, waitFor } from './helpers/stop-private-fixture.js';

async function enqueue(h, content, extra) {
  const from = { kind: 'user', userId: 'owner' };
  return h.queue.send(
    h.messages,
    {
      from,
      userId: 'owner',
      threadId: 'thread',
      content,
      mentions: ['opus'],
      timestamp: Date.now(),
      deliveryStatus: 'queued',
      ...(extra ? { extra } : {}),
    },
    {
      kind: 'conversation_input',
      threadId: 'thread',
      userId: 'owner',
      from,
      ownerAuthProvenance: 'unknown',
      content,
      targetCats: ['opus'],
      intent: 'execute',
      autoExecute: true,
    },
  );
}

test('a head entry retired by a refused Task handoff lets the same cat start the next entry', async (t) => {
  const h = await stopFixture(t, { idle: true });
  const applied = [];
  h.processor.deps.ordinaryTaskHandoffs = {
    async apply(sourceId) {
      applied.push(sourceId);
      return { kind: 'refused', reason: 'task_assignment_changed' };
    },
  };
  const head = await enqueue(h, 'stale review return', {
    taskHandoff: {
      taskId: 'task-1',
      expectedOwnerRevision: 0,
      targetCatId: 'opus',
      targetThreadId: 'thread',
    },
  });
  await enqueue(h, 'later approval');

  await h.processor.requestDrain('thread');
  await waitFor(() => h.starts.includes('later approval'));

  assert.deepEqual(applied, [head.message.id], 'the head went through the Task handoff admission');
  assert.equal(h.starts.includes('stale review return'), false, 'the refused head never runs');
  assert.equal(await h.queue.getDurableEntry('thread', head.entry.id), null, 'the refused head is retired');
});
