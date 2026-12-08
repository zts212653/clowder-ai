import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishThreadSummaryDelta } from '../../../dist/domains/plugin/host-surface/memory/cue/thread-summary-notification.js';

test('each canonical notification sends exactly one typed delta with legacy counts and signal bits', async () => {
  const calls = [];
  const provider = {
    async attempt(request, caller) {
      await caller.assertCurrent();
      calls.push({ request, userId: caller.userId, callerThread: caller.threadId });
      return { status: 'succeeded', value: 1 };
    },
  };
  const threadId = 'canonical-thread';
  const ownerUserId = 'memory-owner';
  const append = 'KD- PR #12 will fix file.ts';
  const publication = '💭';
  await publishThreadSummaryDelta(provider, ownerUserId, threadId, append);
  await publishThreadSummaryDelta(provider, ownerUserId, threadId, publication);
  assert.deepEqual(
    calls,
    [
      [append, 7],
      [publication, 0],
    ].map(([content, signals]) => ({
      request: {
        operation: 'index.threads.write',
        input: { kind: 'delta', threadId, tokens: Math.ceil(content.length / 4), signals },
      },
      userId: ownerUserId,
      callerThread: threadId,
    })),
  );
});

test('unavailable Plugin preserves the explicit delivery outcome', async () => {
  const offline = {
    async attempt() {
      return { status: 'failed', effect: 'not_started' };
    },
  };
  await assert.rejects(publishThreadSummaryDelta(offline, 'owner', 'thread', 'message'), {
    message: 'memory_unavailable',
    effect: 'not_started',
  });
});
