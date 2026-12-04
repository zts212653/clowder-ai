import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { lifecycleIdFor } from '../dist/domains/messaging/lifecycle-delivery.js';
import { waitFor } from './helpers/issue1371-queue-harness.js';
import { canonicalTestMessageInput, canonicalTestQueueInput } from './helpers/message-from-fixtures.js';
import { startWindowsLateStopQueue } from './helpers/windows-provider-late-stop-fixture.js';

for (const kind of [
  'native',
  'native-between',
  'mock-between',
  'replacement',
  'store-retry',
  'replacement-store-retry',
  'foreground-store-retry',
  'foreground-replacement-store-retry',
  'foreground-stop',
  'foreground-stop-ledger-read',
  'foreground-stop-ledger-read-exact',
  'foreground-stop-ledger-write',
  'foreground-stop-during-proof-write-ledger-write',
  'foreground-stop-during-terminal-write-ledger-write',
  'foreground-stop-during-proof-write',
  'foreground-stop-during-proof-write-member-retry',
  'foreground-stop-during-proof-write-member-pending',
  'foreground-stop-during-terminal-write',
  'stop-after-deadline',
  'success-before-stop-after-deadline',
  'proof-before-stop-after-deadline',
  'batch-stop-after-deadline',
  'batch-force-reset-after-deadline',
]) {
  const stopDuringProofWrite = kind.startsWith('foreground-stop-during-proof-write');
  const memberFailure = kind.split('-member-')[1];
  const stopDuringTerminalWrite = kind.startsWith('foreground-stop-during-terminal-write');
  const foregroundStop = kind.startsWith('foreground-stop');
  const stopLedgerFault = kind.startsWith('foreground-stop-ledger-read')
    ? 'get'
    : kind.endsWith('-ledger-write')
      ? 'recordUserStopRequested'
      : undefined;
  const native = kind.startsWith('native') || (kind === 'foreground-stop' && process.platform === 'win32');
  const betweenChecks = kind.endsWith('-between');
  const foregroundProof = kind.startsWith('foreground') && !foregroundStop;
  const forceReset = kind === 'batch-force-reset-after-deadline';
  const stopsAfterDeadline = forceReset || kind.endsWith('stop-after-deadline');
  const successWinsStop = kind === 'success-before-stop-after-deadline';
  const proofBeforeStop = kind === 'proof-before-stop-after-deadline';
  const singleTarget = kind === 'stop-after-deadline' || successWinsStop || proofBeforeStop;
  const batchStop = stopsAfterDeadline && !singleTarget;
  const stopWins = (stopsAfterDeadline && !successWinsStop) || foregroundStop;
  const replacesOwner = kind.includes('replacement');
  const failsFirstWrite = kind.endsWith('store-retry');
  test(
    `late Windows Job proof settles the original Queue turn (${kind})`,
    { timeout: 85_000, skip: native && process.platform !== 'win32' },
    async (t) => {
      const {
        h,
        turns,
        state,
        childId,
        threadId,
        userId,
        catId,
        releaseProof,
        proofObserved,
        firstWriteFailure,
        allowRetry,
        status,
        entered,
        stopWriting,
        allowStopWrite,
        successWriting,
        allowSuccessWrite,
        proofWriting,
        allowProofWrite,
        replyWriting,
        allowReplyWrite,
        subscriptionEvents,
      } = await startWindowsLateStopQueue(t, {
        betweenChecks,
        failsFirstWrite,
        forceReset,
        foregroundProof,
        foregroundStop,
        native,
        proofBeforeStop,
        singleTarget,
        stopDuringProofWrite,
        memberFailure,
        stopDuringTerminalWrite,
        stopsAfterDeadline,
        successWinsStop,
      });
      await h.processor.requestDrain(threadId);
      assert.equal(
        await Promise.race([entered.promise.then(() => true), delay(12_000, false, { ref: false })]),
        true,
        JSON.stringify(
          h.processor.deps.log.error.mock.calls.map(({ arguments: args }) => args),
          (_key, value) => (value instanceof Error ? String(value) : value),
        ),
      );
      const queued = canonicalTestQueueInput({
        threadId,
        userId,
        kind: 'conversation_input',
        sourceId: 'queued-after-job',
        content: 'run next once',
        targetCats: [catId],
        intent: 'execute',
      });
      const successor = await h.queue.send(
        h.store,
        canonicalTestMessageInput({
          threadId,
          userId,
          from: queued.from,
          catId: null,
          mentions: queued.targetCats,
          content: queued.content,
          timestamp: Date.now(),
          deliveryStatus: 'queued',
        }),
        queued,
      );
      if (foregroundStop) {
        await waitFor(() => state.verificationStartedAt !== undefined);
        if (stopDuringProofWrite || stopDuringTerminalWrite) {
          releaseProof.resolve();
          await (stopDuringTerminalWrite ? successWriting.promise : proofWriting.promise);
        }
        let injectedStopError = false;
        const originalStopOperation = stopLedgerFault && turns[stopLedgerFault].bind(turns);
        if (stopLedgerFault) {
          turns[stopLedgerFault] = (id, ...args) => {
            if (id === childId && !injectedStopError) {
              injectedStopError = true;
              throw new Error('one Stop ledger failure');
            }
            return originalStopOperation(id, ...args);
          };
        }
        const stop = await h.app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/executions/live/inv-1/cancel`,
          headers: { 'x-cat-cafe-user': userId },
          payload: stopLedgerFault && !kind.endsWith('-exact') ? { catId } : { catId, expectedInvocationId: childId },
        });
        if (stopLedgerFault) turns[stopLedgerFault] = originalStopOperation;
        if (stopDuringTerminalWrite && stopLedgerFault) {
          assert.equal(injectedStopError, true);
          assert.equal(stop.statusCode, 503, stop.body);
          assert.equal(turns.get(childId).userStopRequestedAt, undefined);
          assert.equal(h.tracker.getController(threadId, catId).signal.aborted, false);
          allowSuccessWrite.resolve();
          await waitFor(() => turns.get(childId)?.status === 'succeeded');
          assert.ok(turns.get(childId).providerTeardownAt);
          // This router fixture delegates only pending Job replies to the Queue.
          assert.notEqual(h.store.getById(state.responseId)?.lifecycle?.status, 'canceled');
          return;
        }
        assert.equal(stop.statusCode, 202, stop.body);
        assert.equal(stop.json().cancellationRequested, true);
        assert.equal(stop.json().cancelled, false);
        if (stopLedgerFault) {
          assert.equal(injectedStopError, true);
          assert.equal(stop.json().stopIntentPersistence, 'unconfirmed');
          assert.equal(turns.get(childId).userStopRequestedAt, undefined);
        } else {
          assert.ok(turns.get(childId).userStopRequestedAt);
        }
        assert.equal(h.tracker.getController(threadId, catId).signal.aborted, false);
        assert.equal(h.store.getById(state.responseId).lifecycle.status, 'processing');
        assert.equal(h.processor.hasProcessingSlotReservation(threadId, catId, 'inv-1'), true);
        await h.processor.requestDrain(threadId);
        assert.equal(h.queue.getEntrySnapshot(threadId, userId, successor.entry.id)?.status, 'queued');
        assert.equal(state.calls, 1);
      }
      if (foregroundProof) releaseProof.resolve();
      await status.promise;
      const elapsed = performance.now() - state.verificationStartedAt;
      assert.ok(foregroundProof || foregroundStop || betweenChecks ? elapsed < 29_900 : elapsed >= 29_900);
      await waitFor(() => h.processor.listAbandonedProviderTeardowns(threadId, userId).includes('inv-1'));
      assert.equal(h.store.getById(state.responseId).lifecycle.status, 'processing');
      assert.equal(
        turns.get(childId).providerTeardownAt !== undefined,
        stopDuringProofWrite || stopDuringTerminalWrite,
      );
      assert.equal(state.calls, 1);
      let replacement;
      const replaceOwner = () => {
        h.tracker.completeAll(threadId, [catId]);
        replacement = h.tracker.start(threadId, catId, userId, [catId], 'inv-1');
        assert.ok(
          h.tracker.bindLifecycleActiveRun(
            {
              threadId,
              targetId: catId,
              invocationId: 'replacement-child',
              responseMessageId: 'replacement-r',
              inputEntryIds: [],
              inputMessageIds: [],
              privateInputEntryIds: [],
              startedAt: Date.now(),
            },
            'inv-1',
          ),
        );
      };
      if (replacesOwner && !failsFirstWrite) replaceOwner();
      else {
        assert.equal(turns.get(childId).status, 'running');
        if (native) assert.equal(process.kill(state.providerPid, 0), true);
      }
      let exactStopOutcome;
      if (stopsAfterDeadline) {
        const originalController = h.tracker.getController(threadId, catId);
        if (proofBeforeStop) {
          releaseProof.resolve();
          await successWriting.promise;
          assert.equal(turns.get(childId).status, 'running');
          assert.ok(turns.get(childId).providerTeardownAt);
        }
        const stopRequest = h.app.inject({
          method: 'POST',
          url: forceReset
            ? `/api/threads/${threadId}/force-reset`
            : `/api/threads/${threadId}/executions/live/inv-1/cancel`,
          headers: { 'x-cat-cafe-user': userId },
          ...(forceReset ? {} : { payload: proofBeforeStop ? { catId } : { catId, expectedInvocationId: childId } }),
        });
        const stopCompletion = stopRequest.then((response) => response);
        if (singleTarget && !proofBeforeStop) await stopWriting.promise;
        if (successWinsStop) {
          releaseProof.resolve();
          await replyWriting.promise;
          assert.equal(turns.get(childId).status, 'succeeded');
          assert.equal(h.store.getById(state.responseId).lifecycle.status, 'processing');
        }
        allowStopWrite.resolve();
        const stop = await stopCompletion;
        assert.equal(stop.statusCode, 200, stop.body);
        if (proofBeforeStop) {
          exactStopOutcome = { cancelled: stop.json().cancelled, child: turns.get(childId).status };
          allowSuccessWrite.resolve();
        } else if (successWinsStop) {
          exactStopOutcome = { cancelled: stop.json().cancelled, controllerAborted: originalController.signal.aborted };
          allowReplyWrite.resolve();
        } else {
          assert.equal(forceReset ? stop.json().ok : stop.json().cancelled, true, stop.body);
          assert.equal(turns.get(childId).status, 'canceled');
          assert.equal(turns.get(childId).providerTeardownAt, undefined);
          assert.equal(h.store.getById(state.responseId).lifecycle.status, 'canceled');
          assert.equal(h.tracker.getController(threadId, catId), originalController);
          assert.equal(h.tracker.getExecutionId(threadId, catId), undefined);
          assert.equal(h.processor.hasProcessingSlotReservation(threadId, catId, 'inv-1'), true);
          assert.equal(state.calls, 1);
        }
      }
      allowProofWrite.resolve();
      allowSuccessWrite.resolve();
      if (betweenChecks)
        assert.equal(state.negativeChecks, 1, 'the first negative observation hands off the original turn');
      state.proofMayReturn = true;
      releaseProof.resolve();
      assert.equal(await Promise.race([proofObserved.promise, delay(20_000, false, { ref: false })]), true);
      if (failsFirstWrite) {
        await firstWriteFailure.promise;
        assert.equal(turns.get(childId).providerTeardownAt, undefined);
        assert.equal(h.store.getById(state.responseId).lifecycle.status, 'processing');
        assert.equal(state.calls, 1);
        if (replacesOwner) replaceOwner();
        allowRetry.resolve();
      }
      await waitFor(() => turns.get(childId).providerTeardownAt !== undefined);
      if (failsFirstWrite) {
        assert.equal(state.teardownWrites, 2);
        assert.equal(state.positiveChecks, 1);
      }
      await waitFor(() => h.store.getById(state.responseId).lifecycle.status !== 'processing');
      assert.equal(h.store.getById(state.responseId).content, 'the original reply from the exact child');
      if (replacement) {
        assert.equal(h.store.getById(state.responseId).lifecycle.status, 'completed');
        assert.equal(h.tracker.getController(threadId, catId), replacement);
        assert.equal(replacement.signal.aborted, false);
        assert.equal((await h.records.get('inv-1')).status, 'running');
        assert.equal(state.calls, 1);
      } else {
        if (proofBeforeStop) {
          assert.deepEqual(
            { ...exactStopOutcome, finalChild: turns.get(childId).status },
            {
              cancelled: true,
              child: 'canceled',
              finalChild: 'canceled',
            },
          );
        }
        const finalStatus = stopWins ? 'canceled' : 'succeeded';
        assert.equal(h.store.getById(state.responseId).lifecycle.status, stopWins ? 'canceled' : 'completed');
        assert.equal(turns.get(childId).status, finalStatus);
        await waitFor(() => !h.processor.hasProcessingSlotReservation(threadId, catId, 'inv-1'));
        if (stopDuringProofWrite) {
          assert.equal(state.memberReceiptWrites, memberFailure ? 2 : 1);
          const warnings = h.processor.deps.log.warn.mock.calls.filter(
            ({ arguments: [, message] }) =>
              message === '[QueueProcessor] Late Windows Stop member receipt remains pending',
          );
          assert.equal(warnings.length, memberFailure === 'pending' ? 1 : 0);
        }
        if (forceReset) {
          assert.equal(state.calls, 1, 'a whole-thread reset does not auto-start its successor');
        } else {
          await waitFor(
            () => state.nextResponseId && h.store.getById(state.nextResponseId)?.lifecycle.status === 'completed',
          );
          assert.equal(state.calls, 2);
        }
        const parentStatus = forceReset || foregroundStop || (singleTarget && stopWins) ? 'canceled' : 'succeeded';
        const actualParentStatus = (await h.records.get('inv-1')).status;
        if (successWinsStop) {
          assert.deepEqual(
            { ...exactStopOutcome, parent: actualParentStatus },
            {
              cancelled: false,
              controllerAborted: false,
              parent: 'succeeded',
            },
          );
        } else {
          assert.equal(actualParentStatus, parentStatus);
        }
        if (stopsAfterDeadline || foregroundStop) {
          const settled = () =>
            subscriptionEvents.filter(
              ({ executionId, state }) => executionId === lifecycleIdFor('inv-1') && state === 'settled',
            );
          await waitFor(() => settled().length > 0);
          assert.deepEqual(
            settled().map(({ outcome }) => outcome),
            [parentStatus === 'canceled' ? 'cancelled' : 'completed'],
          );
        }
        if (batchStop) {
          assert.equal(turns.get('completed-sibling').status, 'succeeded');
          assert.equal(h.store.getById(state.siblingResponseId).lifecycle.status, 'completed');
        }
      }
    },
  );
}
