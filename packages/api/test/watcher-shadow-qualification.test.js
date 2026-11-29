import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { qualifyShadowThreads } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-material.js';

test('qualification excludes watcher executions and watcher-woken work; long strata retain frozen source coordinates', async () => {
  const threads = new ThreadStore(),
    messages = new MessageStore(),
    executions = new InMemoryTurnExecutionStore();
  const userId = 'owner',
    thread = await threads.create(userId),
    now = Date.now() + 10_000;
  const trigger = await messages.append({
    userId,
    threadId: thread.id,
    from: { kind: 'system', service: 'watcher-panel' },
    content: 'watcher',
    mentions: [],
    timestamp: now - 1000,
    source: { connector: 'watcher-panel', label: 'watcher', icon: 'watcher' },
  });
  let count = 0;
  async function row(executionKind = 'ordinary', watcherWake = false) {
    const invocationId = `row-${count++}`;
    executions.createRunning({
      invocationId,
      parentInvocationId: `p-${invocationId}`,
      userId,
      threadId: thread.id,
      catId: 'codex',
      executionKind,
      startedAt: now - 1000,
      ...(watcherWake ? { causal: { triggerMessageId: trigger.id } } : {}),
    });
    executions.transitionTerminal(invocationId, { status: 'succeeded', endedAt: now - 900 });
    executions.markResponseSettled(invocationId, { kind: 'no_response', reason: 'empty_turn', settledAt: now - 800 });
  }
  for (let i = 0; i < 3; i++) await row();
  for (let i = 0; i < 8; i++) await row('ordinary', true);
  await row('watcher');
  let [q] = await qualifyShadowThreads({ threads, messages, executions }, userId, now, [thread.id]);
  assert.equal(q.preWorkRounds, 3);
  assert.equal(q.stratum, 'short');
  assert.equal(q.preWorkInvocationIds.length, 3);
  for (let i = 0; i < 5; i++) await row();
  [q] = await qualifyShadowThreads({ threads, messages, executions }, userId, now, [thread.id]);
  assert.equal(q.preWorkRounds, 6);
  assert.equal(q.preWorkRoundsAtLeast, true);
  assert.equal(q.stratum, 'command_long');
  assert.equal(q.preWorkInvocationIds.length, 6);
  assert.equal(q.preWorkWindow.throughSequence, executions.settledHead(userId));
});
