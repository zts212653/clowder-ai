import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const callbacksSource = readFileSync(new URL('../src/routes/callbacks.ts', import.meta.url), 'utf8');

function block(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

describe('F167 successor runtime wiring', () => {
  it('injects ActionSuccessorAdmissionService into callbacksRoutes, the live action carrier owner', () => {
    const callbackOpts = block('const callbackOpts = {', 'await app.register(callbacksRoutes, callbackOpts);');
    assert.match(
      callbackOpts,
      /actionSuccessorAdmissionService/,
      'callbackOpts must receive the constructed admission service or every structured carrier returns action_fence_unavailable',
    );
  });

  it('wires Task orphan recovery through the existing lease, Task, Message, and Queue owners', () => {
    const actionWiring = block(
      "import('./domains/ball-custody/RedisActionSuccessorLeaseStore.js')",
      'const [dispatchApprovalMod, redisDispatchApprovalMod]',
    );
    assert.match(actionWiring, /new orphanRecoveryMod\.TaskActionSuccessorOrphanRecovery\(/);
    assert.match(actionWiring, /tasks: taskStore/);
    assert.match(actionWiring, /messages: messageStore/);
    assert.match(actionWiring, /queue: invocationQueue/);
    assert.match(actionWiring, /invocationRecords: invocationRecordStore/);
    assert.match(actionWiring, /turnExecutions: turnExecutionStore/);
    assert.match(actionWiring, /delegates: taskApprovedDelegateProvider/);
    assert.match(actionWiring, /new orphanAtomicStoreMod\.RedisActionSuccessorOrphanCarrierAtomicStore\(redis\)/);
    const callbackOpts = block('const callbackOpts = {', 'await app.register(callbacksRoutes, callbackOpts);');
    assert.match(callbackOpts, /taskActionSuccessorOrphanRecovery/);
  });

  it('does not pretend messagesRoutes consumes ActionSuccessorAdmissionService', () => {
    const messagesOpts = block('const messagesOpts = {', 'await app.register(messagesRoutes, messagesOpts);');
    assert.doesNotMatch(
      messagesOpts,
      /actionSuccessorAdmissionService/,
      'messagesOpts is not the callback carrier DI boundary; pseudo-wiring here hid the live omission',
    );
  });

  it('keeps plugin business out of the Task truth resolver', () => {
    assert.doesNotMatch(source, /pluginPredicateProvider|predicateProvider:|authorizeDispatchRecovery/);
  });

  it('keeps local review out of action lease settlement and recovery wiring', () => {
    assert.doesNotMatch(source, /LocalReview(?:CompletionBootstrap|VerdictService|EvidenceProvider)/);
    assert.doesNotMatch(callbacksSource, /record-local-review-verdict|recover-local-review-verdict/);
    assert.match(callbacksSource, /localReviewVerdict/);
    assert.match(callbacksSource, /reviewedHeadSha/);
  });

  it('reconciles pending return carriers at boot and periodically through the existing queue', () => {
    const queueWiring = block('const invocationQueue = new InvocationQueue(', 'const onReconciledZombie =');
    assert.match(queueWiring, /new ActionSuccessorRecoverySweep\(/);
    assert.match(queueWiring, /idempotencyKey: carrier\.idempotencyKey/);
    assert.match(queueWiring, /actionSuccessorFence: carrier\.fence/);
    assert.match(queueWiring, /actionSuccessorInvocationIdempotencyKey\(carrier\.idempotencyKey\)/);
    assert.match(queueWiring, /invocationRecordStore\.getByIdempotencyKey\(/);
    assert.match(queueWiring, /classifyInvocationRecoveryStatus\(/);
    assert.match(queueWiring, /outcome: 'completed'/);
    assert.doesNotMatch(queueWiring, /outcome: 'durable'/);
    assert.match(queueWiring, /registerRecoveryLoop\(\{\s*id: 'action-successor',\s*intervalMs: 30_000/);
    assert.match(queueWiring, /runOnce: async[\s\S]*await runRecoveryCycle\(\)/);
  });

  it('stops periodic recovery before the Redis shutdown save can block new ticks', () => {
    const beforeSave = block('shuttingDown = true;', 'await redisClient.bgsave()');
    assert.ok(beforeSave.includes('taskRunnerV2.stop()'));
  });

  it('keeps approved speech published and proves durable Queue custody before reporting delivery', () => {
    const deliveryWiring = block(
      'const deliverApprovedActionCarrier = async (',
      'if (actionSuccessorLeaseStore && actionSubjectTruthResolver) {',
    );
    assert.doesNotMatch(deliveryWiring, /deliveryStatus: 'queued'/);
    assert.match(deliveryWiring, /appendA2ASourceWithLedgerAdmission\(/);
    assert.match(deliveryWiring, /enqueueA2ATargets\(/);
    assert.match(deliveryWiring, /classifyApprovedActionCarrier\(proposal, message, entries, fence\)/);
    const custodyProof = deliveryWiring.indexOf("if (admittedState.outcome !== 'admitted')");
    const visibleBroadcast = deliveryWiring.indexOf('actionSocketManager.broadcastAgentMessage(');
    const deliverySuccess = deliveryWiring.lastIndexOf(
      "return { outcome: 'enqueued', deliveredMessageId: storedMsg.id }",
    );
    assert.ok(custodyProof >= 0 && custodyProof < visibleBroadcast);
    assert.ok(visibleBroadcast < deliverySuccess);
  });

  it('revalidates frozen dispatch truth through the canonical resolver before recovery delivery', () => {
    const recoveryWiring = block(
      'if (actionSuccessorLeaseStore && actionSubjectTruthResolver) {',
      'const onReconciledZombie =',
    );
    assert.match(recoveryWiring, /dispatch:\s*{[\s\S]*truthResolver: actionSubjectTruthResolver/);
    assert.match(recoveryWiring, /deliver: deliverApprovedActionCarrier/);
  });
});
