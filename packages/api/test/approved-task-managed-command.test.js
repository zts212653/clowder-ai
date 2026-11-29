import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTaskHandoffSource } from '../dist/domains/ball-custody/task-handoff-source.js';
import {
  approvedTaskFixture,
  OWNER,
  runApprovedTaskProvider as runProvider,
  TARGET,
  USER,
} from './helpers/approved-task-contract-fixture.js';
import {
  completedWake,
  controlledCommand,
  copyWake,
  hold,
  post,
  publish,
} from './helpers/approved-task-managed-command-fixture.js';
import { isolateManagedJobData } from './helpers/isolated-managed-job-data.js';
import { redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

isolateManagedJobData();

const REVIEWER = 'opus';

async function fixture(t, memory) {
  const f = await approvedTaskFixture(t, {
    autoStart: true,
    legacy: false,
    memory,
    managedCommands: true,
    preferredCats: [TARGET, REVIEWER],
  });
  const [seed] = await f.queue.listAllDurable(f.childId);
  f.seed = await f.messages.getById(seed.payload.messageId);
  return f;
}

function ask(f, headers, round) {
  return publish(f, headers, {
    content: `Review ${round}`,
    targetCats: [REVIEWER],
    clientMessageId: `review-${round}`,
  });
}

async function vote(f, request, verdict) {
  let review;
  const payload = {
    content: 'Exact HEAD review completed.',
    targetCats: [TARGET],
    clientMessageId: `vote-${request.id}-${verdict}`,
    localReviewVerdict: verdict,
    reviewSubjectRef: 'pr:example/cat-cafe#1242',
    reviewedHeadSha: 'a'.repeat(40),
    acceptedSourceRef: `${f.origin.threadId}#${f.origin.id}`,
    acceptedRevision: f.origin.id,
  };
  await runProvider(f, REVIEWER, request, async (headers) => {
    review = await publish(f, headers, payload);
    assert.equal((await publish(f, headers, payload)).id, review.id, 'the same verdict callback is idempotent');
  });
  assert.equal(review.replyTo, request.id);
  return review;
}

function done(f, headers, resultMessageId) {
  return post(f, 'update-task', headers, {
    taskId: f.task.id,
    status: 'done',
    expectedOwnerRevision: 0,
    resultMessageId,
  });
}

async function binding(f, source, invocationId) {
  const task = await f.tasks.get(f.task.id);
  assert.equal(task.executionRef?.invocationId, invocationId, 'command wake reached provider without binding');
  assert.equal(task.executionRef.sourceMessageId, source.id);
  assert.equal(task.lastAppliedHandoffMessageRef, `message:${f.seed.id}`);
  return task.executionRef;
}

async function whileProviderActive(f, source, during) {
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  const provider = runProvider(f, TARGET, source, async (headers, invocationId) => {
    const execution = await binding(f, source, invocationId);
    started.resolve({ headers, execution });
    await released.promise;
  });
  try {
    await during(
      await Promise.race([
        started.promise,
        provider.then(() => assert.fail('the author ended before the competing source arrived')),
      ]),
    );
  } finally {
    released.resolve();
    await provider;
  }
}

function startAs(f, source, overrides = {}, parent = 'other-parent') {
  return f.handoffs.start(
    source.id,
    {
      userId: USER,
      threadId: f.childId,
      catId: TARGET,
      invocationId: 'other-invocation',
      ...overrides,
    },
    parent,
  );
}

for (const memory of [true, false]) {
  const backend = memory ? 'in-memory' : 'isolated Redis';
  const options = memory ? {} : { skip: redisIsolationSkipReason(process.env.REDIS_URL) };
  test(`${backend}: real hold_ball completion binds before the next approved Task provider`, options, async (t) => {
    const f = await fixture(t, memory);
    let registration;
    let wake;
    let predecessor;
    await runProvider(f, TARGET, f.seed, async (headers, invocationId) => {
      predecessor = invocationId;
      registration = await hold(f, headers, 'printf task-managed-result');
      wake = await completedWake(f, registration);
      assert.equal((await f.handoffs.apply(wake.id)).kind, 'waiting', 'a live writer keeps the wake queued');
    });
    assert.equal(wake.source.meta.managedJobReceipt, 'terminal');
    assert.equal(isTaskHandoffSource(wake), true);
    assert.match(wake.content, /task-managed-result/);
    assert.ok((await f.turns.get(predecessor)).providerTeardownAt);
    for (const overrides of [{ userId: 'other-tenant' }, { catId: REVIEWER }, { threadId: f.source.id }]) {
      await assert.rejects(startAs(f, wake, overrides), /task_execution_target_mismatch/);
    }
    const copied = await copyWake(f, wake);
    assert.equal((await f.handoffs.apply(copied.id)).reason, 'task_managed_command_source_invalid');
    assert.equal((await f.handoffs.apply(wake.id)).kind, 'replayed');
    await runProvider(f, TARGET, wake, async (_headers, invocationId) => {
      const bound = await binding(f, wake, invocationId);
      assert.equal(await startAs(f, wake, { invocationId }, bound.parentInvocationId), f.task.id);
      await assert.rejects(startAs(f, wake, { invocationId }), /task_execution_still_running/);
      assert.deepEqual((await f.tasks.get(f.task.id)).executionRef, bound);
      assert.equal((await f.handoffs.apply(wake.id)).kind, 'waiting');
    });
    assert.equal((await f.handoffs.apply(wake.id)).kind, 'notification');
  });

  for (const first of ['command', 'review']) {
    test(
      `${backend}: ${first} arrives first, then a second review and a managed final result report once`,
      options,
      async (t) => {
        const f = await fixture(t, memory);
        const controlled = first === 'review' ? await controlledCommand(t) : undefined;
        let request;
        let registration;
        let originalAuth;
        await runProvider(f, TARGET, f.seed, async (headers) => {
          originalAuth = headers;
          request = await ask(f, headers, 1);
          registration = await hold(f, headers, controlled?.command ?? 'printf first-managed-completion');
        });
        let wake;
        let review;
        let secondRequest;
        if (first === 'command') {
          wake = await completedWake(f, registration);
          await whileProviderActive(f, wake, async ({ headers, execution }) => {
            review = await vote(f, request, 'changes_requested');
            assert.equal(review.extra.taskReviewReturn?.predecessorInvocationId, request.extra.stream.turnInvocationId);
            assert.equal((await f.handoffs.apply(review.id)).kind, 'waiting');
            if (f.redis) {
              const raw = await f.redis.hget(`task:${f.task.id}`, 'ordinaryReviewExecution');
              assert.deepEqual(JSON.parse(raw), { handoffMessageId: f.seed.id, execution });
              const origins = await f.redis.hget(`task:${f.task.id}`, 'ordinaryTaskSuccessorOrigins');
              assert.deepEqual(JSON.parse(origins).reviewRequestOrigins, [request.extra.stream.turnInvocationId]);
            }
            secondRequest = await ask(f, headers, 2);
          });
          await runProvider(f, TARGET, review, async (_headers, invocationId) => binding(f, review, invocationId));
        } else {
          review = await vote(f, request, 'changes_requested');
          const premature = await copyWake(f, {
            source: {
              connector: 'hold-ball',
              label: 'Hold',
              icon: '🏓',
              meta: {
                phase: 'wake',
                ordinaryTaskContinuation: true,
                managedJobReceipt: 'terminal',
                jobId: registration.wakeWhen.jobId,
                taskId: registration.taskId,
                catId: TARGET,
                threadId: f.childId,
              },
            },
          });
          assert.equal((await f.handoffs.apply(premature.id)).reason, 'task_managed_command_completion_unverified');
          await whileProviderActive(f, review, async ({ headers }) => {
            secondRequest = await ask(f, headers, 2);
            await controlled.release();
            wake = await completedWake(f, registration);
            assert.equal((await f.handoffs.apply(wake.id)).kind, 'waiting');
          });
          await runProvider(f, TARGET, wake, async (_headers, invocationId) => binding(f, wake, invocationId));
        }
        assert.equal((await f.handoffs.apply(wake.id)).kind, 'notification');
        assert.equal((await f.handoffs.apply(review.id)).kind, 'refused');
        const secondReview = await vote(f, secondRequest, 'approved');
        assert.equal(secondReview.extra.taskReviewReturn?.requestMessageId, secondRequest.id);
        await runProvider(f, TARGET, secondReview, async (headers, invocationId) => {
          await binding(f, secondReview, invocationId);
          registration = await hold(f, headers, 'printf checked-final-result');
          assert.equal(
            (await hold(f, headers, 'printf checked-final-result')).wakeWhen.jobId,
            registration.wakeWhen.jobId,
          );
        });
        const lastWake = await completedWake(f, registration);
        const body = 'Final report from the actual command continuation.';
        const attachment = { v: 1, id: 'managed-evidence', kind: 'thread', threadId: f.childId, title: 'Evidence' };
        const card = { v: 1, id: 'managed-result', kind: 'card', title: 'Results', bodyMarkdown: 'Verified.' };
        const late = await controlledCommand(t);
        let lateRegistration;
        let lateRequest;
        let report;
        await runProvider(f, TARGET, lastWake, async (headers, invocationId) => {
          await binding(f, lastWake, invocationId);
          const missing = await done(f, headers);
          assert.equal(missing.statusCode, 409, missing.body);
          assert.equal(missing.json().reason, 'task_result_message_required');
          const result = await publish(f, headers, {
            content: `${body}\n\n\`\`\`cc_rich\n${JSON.stringify({ v: 1, blocks: [card] })}\n\`\`\``,
            contextAttachments: [attachment],
          });
          lateRequest = await ask(f, headers, 3);
          lateRegistration = await hold(f, headers, late.command);
          assert.equal((await done(f, originalAuth, result.id)).statusCode, 401, 'the earlier callback is retired');
          const committed = await done(f, headers, result.id);
          assert.equal(committed.statusCode, 200, committed.body);
          report = committed.json().terminalReport;
          const retry = await done(f, headers, result.id);
          assert.equal(retry.statusCode, 200, retry.body);
          assert.deepEqual(retry.json().terminalReport, { ...report, replayed: true });
        });
        assert.equal((await f.tasks.get(f.task.id)).ordinaryFinalReport.handoffMessageId, f.seed.id);
        const returned = await f.messages.getById(report.messageId);
        assert.equal(returned.content, body);
        assert.deepEqual(returned.contentBlocks, [{ type: 'context_attachment', attachment }]);
        assert.deepEqual(returned.extra.rich, { v: 1, blocks: [card] });
        assert.equal((await f.queue.listAllDurable(f.source.id)).length, 1);
        assert.equal((await f.handoffs.apply(lastWake.id)).kind, 'notification');
        await late.release();
        const lateWake = await completedWake(f, lateRegistration);
        assert.equal((await f.handoffs.apply(lateWake.id)).kind, 'notification');
        assert.equal((await vote(f, lateRequest, 'approved')).extra?.taskReviewReturn, undefined);
      },
    );
  }

  test(
    `${backend}: a proved legacy handoff can resume a managed command without authorizing review returns`,
    options,
    async (t) => {
      const f = await approvedTaskFixture(t, {
        memory,
        legacy: false,
        legacyProposer: REVIEWER,
        managedCommands: true,
        preferredCats: [TARGET, REVIEWER],
      });
      const continuation = await f.continueTask();
      assert.equal(continuation.statusCode, 200, continuation.body);
      const handoff = await f.implement({
        action: {
          actionFamily: 'implement',
          subjectRef: `subject:task:${f.task.id}`,
          successorSlot: 'implementer',
          mode: 'single',
          terminalPredicate: { kind: 'task_done' },
          expectedOwnerRevision: 0,
        },
      });
      assert.equal(handoff.statusCode, 200, handoff.body);
      f.seed = await f.messages.getById(handoff.json().messageId);
      assert.equal(f.seed.extra.taskHandoff.approvedAnchor.returnsOrdinaryResult, true);
      assert.equal('approval' in f.seed.extra.taskHandoff.issuer, false);
      let registration;
      let request;
      await runProvider(f, TARGET, f.seed, async (headers, invocationId) => {
        await binding(f, f.seed, invocationId);
        request = await ask(f, headers, 'legacy');
        registration = await hold(f, headers, 'printf legacy-managed-command');
      });
      const review = await vote(f, request, 'approved');
      assert.equal(review.extra?.taskReviewReturn, undefined);
      const wake = await completedWake(f, registration);
      await runProvider(f, TARGET, wake, async (headers, invocationId) => {
        await binding(f, wake, invocationId);
        const result = await publish(f, headers, { content: 'The original legacy Task is verified.' });
        const response = await done(f, headers, result.id);
        assert.equal(response.statusCode, 200, response.body);
      });
      assert.equal((await f.tasks.get(f.task.id)).ordinaryFinalReport.handoffMessageId, f.seed.id);
    },
  );

  test(
    `${backend}: a real command registered by an unbound turn stays an ordinary notification`,
    options,
    async (t) => {
      const f = await fixture(t, memory);
      await runProvider(f, TARGET, f.seed, async () => {});
      const ordinary = await f.messages.append({
        threadId: f.childId,
        userId: USER,
        from: { kind: 'user', userId: USER },
        content: 'An ordinary message',
        mentions: [TARGET],
        timestamp: Date.now(),
      });
      let registration;
      await runProvider(f, TARGET, ordinary, async (headers) => {
        assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
        registration = await hold(f, headers, 'printf unbound-command');
      });
      const wake = await completedWake(f, registration);
      assert.equal(isTaskHandoffSource(wake), false);
      await runProvider(f, TARGET, wake, async (headers) => {
        assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
        const result = await publish(f, headers, { content: 'A note from an unbound command.' });
        assert.equal((await done(f, headers, result.id)).statusCode, 409);
      });
    },
  );

  test(`${backend}: assignment ABA and withdrawn sources fence a real managed completion`, options, async (t) => {
    const f = await fixture(t, memory);
    let registration;
    await runProvider(f, TARGET, f.seed, async (headers) => {
      registration = await hold(f, headers, 'printf completion-withdrawal-probe');
    });
    const wake = await completedWake(f, registration);
    const unknownJob = await copyWake(f, wake, { jobId: `managed-job-${'0'.repeat(40)}` });
    assert.equal((await f.handoffs.apply(unknownJob.id)).kind, 'refused');
    assert.equal((await f.handoffs.apply(wake.id)).kind, 'replayed');
    const mutate = f.tasks.mutateOrdinaryTask.bind(f.tasks);
    f.tasks.mutateOrdinaryTask = async (command, fence) => {
      if (command.kind === 'bind_successor_execution') await f.messages.softDelete(wake.id, USER);
      return mutate(command, fence);
    };
    await assert.rejects(startAs(f, wake), /task_managed_command_source_invalid/);
    assert.equal((await f.handoffs.apply(wake.id)).reason, 'task_managed_command_source_invalid');
    assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
    // A second real wake is prepared in its own isolated aggregate so withdrawal cannot mask the ABA check.
    const aba = await fixture(t, memory);
    await runProvider(aba, TARGET, aba.seed, async (headers) => {
      registration = await hold(aba, headers, 'printf completion-owner-aba-probe');
    });
    const abaWake = await completedWake(aba, registration);
    assert.equal((await aba.handoffs.apply(abaWake.id)).kind, 'replayed');
    await aba.tasks.update(aba.task.id, { ownerCatId: REVIEWER });
    await aba.tasks.update(aba.task.id, { ownerCatId: OWNER });
    assert.equal((await aba.tasks.get(aba.task.id)).ownerRevision, 2);
    assert.equal((await aba.handoffs.apply(abaWake.id)).reason, 'task_managed_command_authority_mismatch');
  });
}
