import assert from 'node:assert/strict';
import { test } from 'node:test';
import './helpers/setup-cat-registry.js';
import { decideApprovedTaskContinuation } from '../dist/domains/ball-custody/approved-task-continuation.js';
import { createTypedWaitRegistration } from '../dist/domains/ball-custody/TypedWaitRegistration.js';
import { RedisQueueLedgerStore } from '../dist/domains/cats/services/agents/invocation/queue-ledger/RedisQueueLedgerStore.js';
import { DeploymentWaitLifecycleService } from '../dist/domains/runtime-deployment/DeploymentWaitLifecycleService.js';
import {
  approvedTaskFixture,
  OWNER,
  runApprovedTaskProvider,
  TARGET,
  USER,
} from './helpers/approved-task-contract-fixture.js';
import { invalidateAtRedisCommit } from './helpers/approved-task-readmission-fixture.js';
import { connectorDeliveryHarness } from './helpers/connector-delivery-harness.js';
import { redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

const PROPOSER = 'opus';

function fixture(t, memory, options = {}) {
  return approvedTaskFixture(t, { memory, legacy: false, legacyProposer: PROPOSER, ...options });
}

function handoff(f, target = TARGET, issuerHeaders) {
  return f.implement(
    {
      targetCats: [target],
      clientMessageId: `manual-legacy-${target}`,
      action: {
        actionFamily: 'implement',
        subjectRef: `subject:task:${f.task.id}`,
        successorSlot: 'implementer',
        mode: 'single',
        terminalPredicate: { kind: 'task_done' },
        expectedOwnerRevision: 0,
      },
    },
    issuerHeaders,
  );
}

async function settleDeploymentWait(f) {
  const generation = 1;
  const subjectRef = 'deployment:legacy-owner-fixture:runtime';
  const active = {
    v: 1,
    generation,
    subjectRef,
    ownerFence: { kind: 'containing_task', generation },
    baseline: { bootSequence: 1, bootId: 'boot-1', capturedAt: 100 },
    continuation: {
      when: [{ kind: 'new_ready_boot', services: ['api'] }],
      // biome-ignore lint/suspicious/noThenProperty: Frozen deployment continuation contract.
      then: 'Verify in the approved child.',
    },
    createdAt: 100,
    autoRenew: false,
  };
  assert.ok(
    await f.tasks.replaceDeploymentWaitIfGeneration(f.task.id, {
      expectedGeneration: null,
      expectedDeploymentWait: undefined,
      deploymentWait: { await: active },
      waitRegistration: createTypedWaitRegistration({
        task: f.task,
        active,
        invocationId: f.auth.invocationId,
        source: { kind: 'primary', sourceMessageId: f.origin.id },
        authorization: { ownerAuthProvenance: 'strict' },
      }),
      status: 'blocked',
    }),
  );
  const observation = {
    subjectRef,
    bootId: 'boot-2',
    bootSequence: 2,
    runningRevision: '1'.repeat(40),
    readyServices: ['api'],
    observedAt: 500,
  };
  const connector = connectorDeliveryHarness({
    messageStore: f.messages,
    ...(f.redis ? { ledgerStore: new RedisQueueLedgerStore(f.redis) } : {}),
  });
  const lifecycle = new DeploymentWaitLifecycleService({
    taskStore: f.tasks,
    messageStore: f.messages,
    deliveryDeps: connector.deliveryDeps,
    currentObservation: async () => observation,
    log: { info() {}, warn() {}, error() {} },
  });
  const delivery = await lifecycle.observe({ taskId: f.task.id, observation });
  assert.equal(delivery.kind, 'notified', JSON.stringify(delivery));
  const wake = await f.messages.getById(delivery.messageId);
  const lifecycleIdentity = {
    orderKey: wake.lifecycle.orderKey,
    ...(wake.lifecycle.producerInvocationId ? { producerInvocationId: wake.lifecycle.producerInvocationId } : {}),
    targetId: OWNER,
    statusMessageId: 'verified-deployment',
  };
  await f.messages.advanceLifecycleInputDispatch(wake.id, {
    ...lifecycleIdentity,
    phase: 'dispatched',
    dispatchedAt: 505,
  });
  await f.messages.advanceLifecycleInputDispatch(wake.id, { ...lifecycleIdentity, phase: 'settled' });
  assert.ok((await f.tasks.get(f.task.id)).deploymentWait.transportAttempt.messageId);
}

for (const memory of [true, false]) {
  const label = memory ? 'in-memory' : 'isolated Redis';
  const options = memory ? {} : { skip: redisIsolationSkipReason(process.env.REDIS_URL) };

  test(
    `${label}: a different proposer recovers the original approved Task, binds once and returns its saved result`,
    options,
    async (t) => {
      const f = await fixture(t, memory);
      const approved = await f.proposals.get(f.proposalId);
      assert.equal(approved.sourceCatId, PROPOSER);
      assert.equal(approved.taskStartOwnerRevision, undefined);
      assert.ok(approved.approvedTaskContract);
      const child = await f.threads.get(f.childId);
      assert.equal(
        decideApprovedTaskContinuation(
          { ...f.input, actor: { userId: USER, catId: OWNER, threadId: f.source.id } },
          approved,
          { ...f.task, ownerRevision: undefined },
          child,
          null,
          f.origin,
        ).reason,
        'authority_mismatch',
      );
      let proposerHeaders;
      for (const [userId, catId] of [
        [USER, PROPOSER],
        ['foreign-user', OWNER],
      ]) {
        const threadId =
          userId === USER ? f.source.id : (await f.threads.create(userId, 'An unrelated tenant', process.cwd())).id;
        const auth = await f.registry.create(userId, catId, threadId, undefined, f.origin.id);
        const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
        if (catId === PROPOSER) proposerHeaders = headers;
        const refused = await f.continueTask({}, headers);
        assert.equal(refused.statusCode, 409, refused.body);
        assert.equal(refused.json().reason, 'authority_mismatch');
      }
      const admitted = await f.continueTask();
      assert.equal(admitted.statusCode, 200, admitted.body);
      const receipt = admitted.json().receipt;
      assert.equal(receipt.ownerCatId, OWNER);
      assert.equal(receipt.ownerThreadId, f.source.id);
      assert.deepEqual(receipt.targetCatIds, [TARGET]);
      assert.equal((await f.continueTask()).json().receipt.receiptId, receipt.receiptId);
      assert.equal((await f.queue.listAllDurable(f.childId)).length, 0);
      assert.ok(proposerHeaders);
      const wrongIssuer = await handoff(f, TARGET, proposerHeaders);
      assert.equal(wrongIssuer.statusCode, 409, wrongIssuer.body);
      const before = await handoff(f, PROPOSER);
      assert.equal(before.statusCode, 409, before.body);
      const response = await handoff(f);
      assert.equal(response.statusCode, 200, response.body);
      const source = await f.messages.getById(response.json().messageId);
      assert.equal((await handoff(f)).json().messageId, source.id);
      assert.equal((await handoff(f, PROPOSER)).statusCode, 409);
      assert.equal((await f.queue.listAllDurable(f.childId)).length, 1);
      assert.ok(source.extra.taskHandoff);
      assert.equal(source.extra.taskHandoff.targetCatId, TARGET);

      await runApprovedTaskProvider(f, TARGET, source, async (headers, invocationId) => {
        const live = await f.tasks.get(f.task.id);
        assert.equal(live.executionRef.invocationId, invocationId);
        assert.equal(live.executionRef.sourceMessageId, source.id);
        assert.equal(live.ownerCatId, OWNER);
        assert.equal(live.ownerRevision, 0);
        const withoutResult = await f.app.inject({
          method: 'POST',
          url: '/api/callbacks/update-task',
          headers,
          payload: { taskId: f.task.id, expectedOwnerRevision: 0, status: 'done' },
        });
        assert.equal(withoutResult.statusCode, 409, withoutResult.body);
        assert.equal(withoutResult.json().reason, 'task_result_message_required');
        const posted = await f.app.inject({
          method: 'POST',
          url: '/api/callbacks/post-message',
          headers,
          payload: {
            content: 'Validated the originally approved repair.',
            contextAttachments: [
              { v: 1, id: 'legacy-proof', kind: 'thread', title: 'Execution evidence', threadId: f.childId },
            ],
          },
        });
        assert.equal(posted.statusCode, 200, posted.body);
        const update = () =>
          f.app.inject({
            method: 'POST',
            url: '/api/callbacks/update-task',
            headers,
            payload: {
              taskId: f.task.id,
              expectedOwnerRevision: 0,
              status: 'done',
              resultMessageId: posted.json().messageId,
            },
          });
        const first = await update();
        assert.equal(first.statusCode, 200, first.body);
        assert.equal(first.json().terminalReport.replayed, false);
        const replay = await update();
        assert.equal(replay.statusCode, 200, replay.body);
        assert.equal(replay.json().terminalReport.replayed, true);
        assert.equal(replay.json().terminalReport.messageId, first.json().terminalReport.messageId);
        assert.equal(replay.json().terminalReport.clientMessageId, first.json().terminalReport.clientMessageId);
        const original = await f.messages.getById(posted.json().messageId);
        const delivered = await f.messages.getById(first.json().terminalReport.messageId);
        assert.ok(original.contentBlocks.some((block) => block.attachment?.id === 'legacy-proof'));
        assert.deepEqual(delivered.contentBlocks, original.contentBlocks);
      });
      assert.equal((await f.queue.listAllDurable(f.source.id)).length, 1);
      assert.equal((await f.tasks.get(f.task.id)).ordinaryFinalReport.handoffMessageId, source.id);
    },
  );

  test(`${label}: a settled deployment wake cannot mask the missing continuation proof`, options, async (t) => {
    const f = await fixture(t, memory);
    await settleDeploymentWait(f);
    const before = await handoff(f);
    assert.equal(before.statusCode, 409, before.body);
    assert.equal(before.json().reason, 'task_approved_contract_unavailable');
    assert.equal((await f.continueTask()).statusCode, 200);
    const after = await handoff(f);
    assert.equal(after.statusCode, 200, after.body);
    const live = await f.tasks.get(f.task.id);
    assert.equal(live.deploymentWait.waitOutcome.delivery, 'delivered');
    assert.equal(live.lastAppliedHandoffMessageRef, `message:${after.json().messageId}`);
  });

  test(`${label}: legacy continuation cannot bypass an active or unproven predecessor`, options, async (t) => {
    const f = await fixture(t, memory);
    const doing = await f.app.inject({
      method: 'POST',
      url: '/api/callbacks/update-task',
      headers: f.headers,
      payload: { taskId: f.task.id, expectedOwnerRevision: 0, status: 'doing' },
    });
    assert.equal(doing.statusCode, 200, doing.body);
    assert.equal((await f.tasks.get(f.task.id)).executionRef.invocationId, f.auth.invocationId);
    assert.equal((await f.continueTask()).statusCode, 200);
    const response = await handoff(f);
    assert.equal(response.statusCode, 200, response.body);
    const messageId = response.json().messageId;
    assert.equal((await f.handoffs.apply(messageId)).kind, 'waiting');
    await f.turns.transitionTerminal(f.auth.invocationId, { status: 'succeeded', endedAt: Date.now() });
    assert.equal((await f.handoffs.apply(messageId)).kind, 'waiting');
    await f.turns.recordProviderTeardown(f.auth.invocationId, Date.now());
    await runApprovedTaskProvider(f, TARGET, await f.messages.getById(messageId), async (_headers, invocationId) => {
      assert.equal((await f.tasks.get(f.task.id)).executionRef.invocationId, invocationId);
    });
  });

  test(`${label}: legacy continuation refuses a withdrawn approval origin and an owner ABA`, options, async (t) => {
    const f = await fixture(t, memory);
    await f.messages.softDelete(f.origin.id, USER);
    const revoked = await f.continueTask();
    assert.equal(revoked.statusCode, 409, revoked.body);
    assert.equal(revoked.json().reason, 'authority_mismatch');

    const granted = await fixture(t, memory);
    assert.equal((await granted.continueTask()).statusCode, 200);
    const sent = await handoff(granted);
    assert.equal(sent.statusCode, 200, sent.body);
    await granted.messages.softDelete(granted.origin.id, USER);
    assert.equal((await granted.handoffs.apply(sent.json().messageId)).kind, 'refused');

    const other = await fixture(t, memory);
    await other.tasks.update(other.task.id, { ownerCatId: PROPOSER });
    await other.tasks.update(other.task.id, { ownerCatId: OWNER });
    assert.equal((await other.tasks.get(other.task.id)).ownerRevision, 2);
    const aba = await other.continueTask();
    assert.equal(aba.statusCode, 409, aba.body);
    assert.equal(aba.json().reason, 'authority_mismatch');
    assert.equal((await other.proposals.get(other.proposalId)).taskContractContinuation, undefined);
  });
}

test(
  'isolated Redis: revocation at continuation commit cannot persist a legacy receipt',
  { skip: redisIsolationSkipReason(process.env.REDIS_URL) },
  async (t) => {
    const f = await fixture(t, false);
    const assertRaced = invalidateAtRedisCommit(f, () => f.messages.softDelete(f.origin.id, USER));
    const response = await f.continueTask();
    assertRaced();
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().reason, 'concurrent_change');
    assert.equal((await f.proposals.get(f.proposalId)).taskContractContinuation, undefined);
    assert.equal((await f.queue.listAllDurable(f.childId)).length, 0);
  },
);
