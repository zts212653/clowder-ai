import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  QueueProcessor,
  queueRetryErrorRowTurnId,
} from '../../src/domains/cats/services/agents/invocation/QueueProcessor.js';

interface FakeEntry {
  id: string;
  threadId: string;
  owner: { kind: 'user'; userId: string };
  targets: string[];
  delivery: Record<string, unknown>;
  enqueuedAt: number;
  status: 'queued';
}

function fixture(maxRetryAttempts = 2) {
  const entries = new Map<string, FakeEntry>();
  const terminalized: string[] = [];
  const entry: FakeEntry = {
    id: 'entry-1',
    threadId: 'thread-1',
    owner: { kind: 'user', userId: 'owner' },
    targets: ['cat-1'],
    delivery: {},
    enqueuedAt: Date.now(),
    status: 'queued',
  };
  entries.set(entry.id, entry);
  const queue = {
    getEntrySnapshotAcrossUsers: (_threadId: string, entryId: string) => entries.get(entryId) ?? null,
    terminalizeEntryDurable: async (_threadId: string, _userId: string, entryId: string) => {
      terminalized.push(entryId);
      const removed = entries.get(entryId) ?? null;
      entries.delete(entryId);
      return removed;
    },
    hasDispatchableQueuedForThread: () => false,
    listPendingAcrossUsers: () => [...entries.values()],
    list: () => [],
  };
  const processor = new QueueProcessor(
    {
      queue,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      socketManager: { emitToUser() {}, broadcastAgentMessage() {}, broadcastToRoom() {} },
      invocationTracker: { has: () => false, classifyExecutionId: () => 'absent' },
    } as never,
    { retryDeferral: { baseDelayMs: 60_000, maxRetryAttempts } },
  );
  return { processor, entries, terminalized };
}

async function failAttempt(processor: QueueProcessor, retryReason: 'permanent_failure' | 'backend_failure') {
  await processor.onInvocationComplete('thread-1', 'cat-1', 'failed', 'inv-1', [], {
    suppressAutomaticDrain: true,
    attemptedQueueEntryIds: ['entry-1'],
    retryReason,
  });
}

test('a permanent configuration failure is terminalized on its first attempt with no retry wait', async () => {
  const { processor, entries, terminalized } = fixture();
  await failAttempt(processor, 'permanent_failure');
  assert.deepEqual(terminalized, ['entry-1']);
  assert.equal(entries.has('entry-1'), false);
});

test('a transient backend failure waits at most its bounded attempts, then retires terminally', async () => {
  const { processor, entries, terminalized } = fixture(2);
  await failAttempt(processor, 'backend_failure');
  assert.deepEqual(terminalized, [], 'the first transient failure keeps its bounded wait');
  assert.equal(entries.has('entry-1'), true);
  await failAttempt(processor, 'backend_failure');
  assert.deepEqual(terminalized, [], 'the second transient failure still waits once');
  await failAttempt(processor, 'backend_failure');
  assert.deepEqual(terminalized, ['entry-1'], 'the exhausted budget retires the row');
  assert.equal(entries.has('entry-1'), false);
  processor.forgetRetryDeferrals('thread-1');
});

test('a Stop clears the pending retry wait for that member', async () => {
  const { processor } = fixture();
  await failAttempt(processor, 'backend_failure');
  const deferrals = (
    processor as unknown as { retryDeferrals: { isDeferred(entryId: string): boolean } }
  ).retryDeferrals;
  assert.equal(deferrals.isDeferred('entry-1'), true);
  processor.forgetRetryDeferrals('thread-1', 'cat-2');
  assert.equal(deferrals.isDeferred('entry-1'), true, 'another member must not clear this wait');
  processor.forgetRetryDeferrals('thread-1', 'cat-1');
  assert.equal(deferrals.isDeferred('entry-1'), false);
  processor.forgetRetryDeferrals('thread-1');
});

test('a Queue row keeps one stable error presentation identity across retries', () => {
  assert.equal(queueRetryErrorRowTurnId('entry-1'), queueRetryErrorRowTurnId('entry-1'));
  assert.notEqual(queueRetryErrorRowTurnId('entry-1'), queueRetryErrorRowTurnId('entry-2'));
});
