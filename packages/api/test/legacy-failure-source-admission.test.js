import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { bindQueueInvocationSourceForCat } from '../dist/domains/cats/services/agents/invocation/invocation-trigger-source.js';
import { commitFailedResponseAndEnqueueA2ACaller } from '../dist/routes/callback-a2a-trigger.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';
import { taskNativeCallbackFixture } from './helpers/task-native-callback-fixture.js';

const owned = ownedRedisFixture('legacy-failure-source');

for (const backend of ['memory', 'redis'])
  for (const state of ['valid', 'canceled', 'whisper', 'deleted']) {
    test(`${backend}: legacy failed response with ${state} input admits only a nonempty legal source set`, async (t) => {
      const f = await taskNativeCallbackFixture(t, backend === 'redis' ? owned.client(`${randomUUID()}:`) : undefined);
      const input = await f.messages.append({
        from: { kind: 'agent', catId: 'codex' },
        userId: 'native-user',
        threadId: f.home.id,
        content: 'Original legacy work',
        mentions: ['opus'],
        timestamp: 100,
        deliveryStatus: 'queued',
        lifecycle: { kind: 'input', orderKey: '100' },
        ...(state === 'whisper' ? { visibility: 'whisper', whisperTo: ['opus'] } : {}),
      });
      const response = await f.messages.append({
        from: { kind: 'agent', catId: 'opus' },
        userId: 'native-user',
        threadId: f.home.id,
        content: '',
        mentions: [],
        timestamp: 110,
        replyTo: input.id,
        lifecycle: {
          kind: 'response',
          orderKey: '110',
          invocationId: 'legacy-failed-child',
          targetId: 'opus',
          inputEntryIds: ['legacy-entry'],
          inputMessageIds: [input.id],
          status: 'processing',
          startedAt: 110,
        },
      });
      assert.equal(response.extra?.a2aFailureReturn, undefined, 'the actual producer consumes a legacy response');
      await f.messages.advanceLifecycleInputDispatch(input.id, {
        kind: 'input',
        orderKey: '100',
        targetId: 'opus',
        phase: 'dispatched',
        statusMessageId: response.id,
        dispatchedAt: 110,
      });
      if (state === 'canceled') {
        await f.messages.markCanceled(input.id);
        assert.equal((await f.messages.getById(input.id)).deliveryStatus, 'canceled');
      }
      if (state === 'deleted') await f.messages.softDelete(input.id, 'native-user');
      await commitFailedResponseAndEnqueueA2ACaller(
        {
          messageStore: f.messages,
          invocationQueue: f.queue,
          queueProcessor: { requestDrain: async () => {} },
          socketManager: { emitToUser() {}, broadcastAgentMessage() {} },
          log: { info() {}, warn() {}, error() {} },
          routingDispatchPreflight: {
            preflight: async (r) => ({
              v: 1,
              ownerId: r.ownerId,
              observedAt: 120,
              resolverState: 'ready',
              targets: r.targetCatIds.map((targetCatId) => ({
                targetCatId,
                disposition: 'accepted',
                reasons: [],
                alternatives: [],
              })),
            }),
          },
        },
        {
          responseMessageId: response.id,
          invocationId: 'legacy-failed-child',
          terminal: { status: 'failed', completedAt: 120, reason: 'provider_error' },
          message: {
            from: { kind: 'agent', catId: 'opus' },
            userId: 'native-user',
            threadId: f.home.id,
            content: 'Provider failed',
            mentions: [],
            timestamp: 120,
            replyTo: input.id,
          },
          userId: 'native-user',
          threadId: f.home.id,
          reporterCatId: 'opus',
          predecessorCatId: 'codex',
          ownerAuthProvenance: 'strict',
        },
      );
      assert.equal((await f.messages.getById(response.id)).lifecycle.status, 'failed', 'failure surface still commits');
      const rows = await f.queue.listAllDurable(f.home.id);
      if (state !== 'valid') {
        assert.deepEqual(rows, [], 'an excluded sole input must not create a doomed wake');
        return;
      }
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].execution.failureReturnSourceMessageIdsByCat, { codex: [input.id] });
      const source = await bindQueueInvocationSourceForCat(rows[0], 'codex', f.messages);
      assert.deepEqual(source.persistentSourceCoords, [
        {
          sourceThreadId: f.home.id,
          sourceMessageId: input.id,
          failureMessageId: response.id,
        },
      ]);
      const auth = await f.registry.create(
        'native-user',
        'codex',
        f.home.id,
        undefined,
        undefined,
        undefined,
        undefined,
        'strict',
        undefined,
        undefined,
        source,
      );
      const updated = await f.app.inject({
        method: 'POST',
        url: '/api/callbacks/update-task',
        headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
        payload: { taskId: f.task.id, expectedOwnerRevision: 0, why: 'Legal legacy source still continues' },
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal((await f.tasks.get(f.task.id)).why, 'Legal legacy source still continues');
    });
  }
