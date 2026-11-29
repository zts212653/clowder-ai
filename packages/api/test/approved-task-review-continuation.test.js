import assert from 'node:assert/strict';
import { test } from 'node:test';
import './helpers/setup-cat-registry.js';
import {
  approvedTaskFixture,
  OWNER,
  runApprovedTaskProvider as runProvider,
  TARGET,
  USER,
} from './helpers/approved-task-contract-fixture.js';
import { redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

const REVIEWER = 'opus';

async function publish(f, headers, payload) {
  const response = await f.app.inject({ method: 'POST', url: '/api/callbacks/post-message', headers, payload });
  assert.equal(response.statusCode, 200, response.body);
  const message = await f.messages.getById(response.json().messageId);
  assert.ok(message, 'the real callback must persist the message');
  return message;
}

async function fixture(t, memory, preferredCats = [TARGET, REVIEWER]) {
  const f = await approvedTaskFixture(t, { autoStart: true, legacy: false, preferredCats, memory });
  const [entry] = await f.queue.listAllDurable(f.childId);
  f.seed = await f.messages.getById(entry.payload.messageId);
  return f;
}

function ask(f, headers, round) {
  return publish(f, headers, {
    content: 'Please review the original Task implementation and its tests.',
    targetCats: [REVIEWER],
    clientMessageId: `review-request-${round}`,
  });
}

function reviewPayload(trigger, decision, source, overrides = {}) {
  return {
    content: 'Exact HEAD review completed.',
    targetCats: [TARGET],
    clientMessageId: `review-return-${trigger.id}-${decision}`,
    localReviewVerdict: decision,
    reviewSubjectRef: 'pr:example/cat-cafe#1242',
    reviewedHeadSha: (decision === 'approved' ? 'b' : 'a').repeat(40),
    acceptedSourceRef: `${source.threadId}#${source.id}`,
    acceptedRevision: source.id,
    ...overrides,
  };
}

async function verdict(f, trigger, decision = 'approved', source = f.origin, overrides = {}) {
  let review;
  await runProvider(f, REVIEWER, trigger, async (headers) => {
    review = await publish(f, headers, reviewPayload(trigger, decision, source, overrides));
  });
  assert.ok(review);
  return review;
}

function done(f, headers, resultMessageId) {
  return f.app.inject({
    method: 'POST',
    url: '/api/callbacks/update-task',
    headers,
    payload: { taskId: f.task.id, status: 'done', expectedOwnerRevision: 0, resultMessageId },
  });
}

async function prepareReview(f) {
  let request;
  await runProvider(f, TARGET, f.seed, async (headers, invocationId) => {
    assert.equal((await f.tasks.get(f.task.id)).executionRef?.invocationId, invocationId);
    request = await ask(f, headers, 1);
  });
  assert.ok(request);
  const predecessorId = request.extra.stream.turnInvocationId;
  assert.ok((await f.turns.get(predecessorId)).providerTeardownAt);
  const task = await f.tasks.get(f.task.id);
  assert.equal(task.executionRef ?? null, null);
  return request;
}

function startAs(f, source, invocationId, actorOverrides = {}) {
  return f.handoffs.start(
    source.id,
    { userId: USER, threadId: f.childId, catId: TARGET, invocationId, ...actorOverrides },
    `parent-${invocationId}`,
  );
}

for (const memory of [true, false]) {
  const backend = memory ? 'in-memory' : 'isolated Redis';
  const options = memory ? {} : { skip: redisIsolationSkipReason(process.env.REDIS_URL) };

  test(
    `${backend}: two review rounds bind fresh authors and report exactly once under the original handoff`,
    options,
    async (t) => {
      const f = await fixture(t, memory);
      const approved = await f.proposals.get(f.proposalId);
      assert.deepEqual(approved.preferredCats, [TARGET, REVIEWER]);
      assert.deepEqual(f.seed.mentions, [TARGET]);
      assert.match(f.seed.content, /^@codex-sol\n\n/);
      assert.match(f.seed.content, /## 独立审查[\s\S]*`cat_cafe_post_message`/);
      assert.ok(f.seed.content.includes(`targetCats: ["${REVIEWER}"]`));
      assert.doesNotMatch(f.seed.content, /行首独立一行/, 'the seed must teach the actual Task review carrier');
      const acceptedSource = {
        acceptedSourceRef: f.seed.content.match(/^`acceptedSourceRef=(.+)`$/m)?.[1],
        acceptedRevision: f.seed.content.match(/^`acceptedRevision=(.+)`$/m)?.[1],
      };
      assert.deepEqual(acceptedSource, {
        acceptedSourceRef: `${approved.sourceThreadId}#${approved.sourceMessageId}`,
        acceptedRevision: approved.sourceMessageId,
      });
      const firstRequest = await prepareReview(f);
      const firstReview = await verdict(f, firstRequest, 'changes_requested', f.origin, acceptedSource);
      assert.equal(firstReview.replyTo, firstRequest.id);
      assert.equal(firstReview.extra.causal.triggerMessageId, firstRequest.id);
      assert.equal(firstReview.extra.taskReviewReturn.handoffMessageId, f.seed.id);
      assert.equal((await f.handoffs.apply(firstReview.id)).kind, 'replayed');

      let secondRequest;
      await runProvider(f, TARGET, firstReview, async (headers, invocationId) => {
        assert.notEqual(invocationId, firstRequest.extra.stream.turnInvocationId);
        const { executionRef } = await f.tasks.get(f.task.id);
        assert.equal(executionRef?.invocationId, invocationId);
        assert.equal(executionRef.sourceMessageId, firstReview.id);
        assert.equal((await done(f, headers)).statusCode, 409, 'review continuation still requires a saved result');
        secondRequest = await ask(f, headers, 2);
      });
      assert.ok(secondRequest);
      assert.equal((await f.handoffs.apply(firstReview.id)).kind, 'refused', 'the previous verdict cannot bind again');
      await assert.rejects(startAs(f, f.seed, 'stale-seed-start'), /execution_changed/);
      const staleRefusal = await verdict(f, firstRequest, 'approved', { id: f.seed.id, threadId: f.source.id });
      assert.equal(staleRefusal.extra.taskReviewReturn, undefined);
      assert.equal(staleRefusal.extra.taskReviewRefusal, undefined, 'a stale predecessor cannot disclose an anchor');

      const secondReview = await verdict(f, secondRequest, 'approved', f.seed);
      const content = 'Approved and verified final result.';
      const attachment = { v: 1, id: 'review-evidence', kind: 'thread', threadId: f.childId, title: 'Review' };
      const card = { v: 1, id: 'review-checks', kind: 'card', title: 'Checks passed', bodyMarkdown: 'Verified.' };
      let report;
      await runProvider(f, TARGET, secondReview, async (headers, invocationId) => {
        const active = await f.tasks.get(f.task.id);
        assert.equal(active.executionRef?.invocationId, invocationId);
        assert.equal(active.executionRef.sourceMessageId, secondReview.id);
        assert.equal(active.lastAppliedHandoffMessageRef, `message:${f.seed.id}`);
        const stale = await done(f, headers, firstRequest.id);
        assert.equal(stale.statusCode, 409);
        assert.equal(stale.json().error, 'task_result_assignment_changed');
        const result = await publish(f, headers, {
          content: `${content}\n\n\`\`\`cc_rich\n${JSON.stringify({ v: 1, blocks: [card] })}\n\`\`\``,
          contextAttachments: [attachment],
        });
        const completion = await done(f, headers, result.id);
        assert.equal(completion.statusCode, 200, completion.body);
        report = completion.json().terminalReport;
        assert.ok(report.clientMessageId.startsWith('ordinary-task-final:'));
        const retry = await done(f, headers, result.id);
        assert.equal(retry.statusCode, 200, retry.body);
        assert.equal(retry.json().terminalReport.messageId, report.messageId);
        assert.equal(retry.json().terminalReport.clientMessageId, report.clientMessageId);
        assert.equal(retry.json().terminalReport.replayed, true);
      });
      const task = await f.tasks.get(f.task.id);
      assert.equal(task.status, 'done');
      assert.equal(task.ordinaryFinalReport.handoffMessageId, f.seed.id);
      const homeResult = await f.messages.getById(report.messageId);
      assert.equal(homeResult.content, content);
      assert.deepEqual(homeResult.contentBlocks, [{ type: 'context_attachment', attachment }]);
      assert.deepEqual(homeResult.extra.rich, { v: 1, blocks: [card] });
      assert.equal((await f.queue.listAllDurable(f.source.id)).length, 1);
      assert.equal((await f.handoffs.apply(secondReview.id)).kind, 'refused');
    },
  );

  test(`${backend}: an approval receipt used as the review source yields a fenced correction`, options, async (t) => {
    const f = await fixture(t, memory);
    const approvalReceipt = await f.messages.append({
      threadId: f.source.id,
      userId: USER,
      from: { kind: 'system', service: 'approval-hub' },
      content: 'The Host acknowledged the approval.',
      mentions: [],
      timestamp: Date.now(),
    });
    const request = await prepareReview(f);
    const payload = reviewPayload(request, 'approved', approvalReceipt);
    const expectedSource = { acceptedSourceRef: `${f.origin.threadId}#${f.origin.id}`, acceptedRevision: f.origin.id };
    let review;
    let refusal;
    await runProvider(f, REVIEWER, request, async (headers) => {
      const post = () => f.app.inject({ method: 'POST', url: '/api/callbacks/post-message', headers, payload });
      const response = await post();
      assert.equal(response.statusCode, 200, response.body);
      review = await f.messages.getById(response.json().messageId);
      assert.equal(review.extra.localReviewVerdict.verdict, 'approved');
      assert.equal(review.extra.taskReviewReturn, undefined);
      refusal = response.json().taskReviewRefusal;
      assert.equal(refusal?.reason, 'task_review_accepted_source_mismatch');
      assert.deepEqual(refusal.expectedAcceptedSource, expectedSource);
      assert.match(refusal.nextStep, /no Task execution binding.*original Task owner/);
      const retry = await post();
      assert.equal(retry.statusCode, 200, retry.body);
      assert.equal(retry.json().messageId, review.id);
      assert.deepEqual(retry.json().taskReviewRefusal, refusal);
    });

    await f.threads.addParticipants(f.childId, [OWNER]);
    for (const [userId, catId] of [
      [USER, OWNER],
      ['foreign', REVIEWER],
    ]) {
      const outsider = await f.registry.create(userId, catId, f.childId);
      const read = await f.app.inject({
        method: 'GET',
        url: `/api/callbacks/get-message?messageId=${review.id}`,
        headers: { 'x-invocation-id': outsider.invocationId, 'x-callback-token': outsider.callbackToken },
      });
      assert.equal(read.json().message?.taskReviewRefusal, undefined);
    }

    await runProvider(f, TARGET, review, async (headers, _invocationId, prompt) => {
      assert.ok(prompt.includes('[Task review continuation refused]'), 'the woken author must see the refusal');
      assert.ok(
        prompt.includes(refusal.nextStep),
        'the author prompt and callback receipt must give the same recovery',
      );
      const read = () =>
        f.app.inject({ method: 'GET', url: `/api/callbacks/get-message?messageId=${review.id}`, headers });
      const context = () =>
        f.app.inject({
          method: 'GET',
          url: `/api/callbacks/thread-context?messageId=${review.id}&before=0&after=0`,
          headers,
        });
      const message = await read();
      assert.equal(message.statusCode, 200, message.body);
      assert.deepEqual(message.json().message.taskReviewRefusal, refusal);
      const history = await context();
      assert.equal(history.statusCode, 200, history.body);
      assert.deepEqual(history.json().messages.find((item) => item.id === review.id)?.taskReviewRefusal, refusal);
      const task = await f.tasks.get(f.task.id);
      assert.equal(task.executionRef ?? null, null);
      assert.equal(task.ordinaryReviewExecution.execution.invocationId, request.extra.stream.turnInvocationId);
      const result = await publish(f, headers, { content: 'The rejected turn cannot submit a final result.' });
      const rejected = await done(f, headers, result.id);
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.equal(rejected.json().error, 'task_result_assignment_changed');
      assert.deepEqual(rejected.json().taskReviewRefusal, refusal);

      await f.messages.softDelete(f.origin.id, USER);
      assert.equal((await read()).json().message.taskReviewRefusal, undefined);
      assert.equal(
        (await context()).json().messages.find((item) => item.id === review.id)?.taskReviewRefusal,
        undefined,
      );
      assert.equal((await done(f, headers, result.id)).json().taskReviewRefusal, undefined);
    });
    assert.equal((await f.queue.listAllDurable(f.source.id)).length, 0);
  });

  for (const approvedReviewer of [true, false]) {
    const reason = approvedReviewer ? 'task_review_request_not_durable' : 'task_review_reviewer_not_approved';
    test(`${backend}: ${reason} is visible without allowing continuation`, options, async (t) => {
      const f = await fixture(t, memory, approvedReviewer ? [TARGET, REVIEWER] : [TARGET]);
      if (!approvedReviewer) await f.threads.addParticipants(f.childId, [REVIEWER]);
      let request = await prepareReview(f);
      if (approvedReviewer) {
        // Drive the same reviewer callback with the exact predecessor on a stored stream carrier.
        request = await f.messages.append({
          userId: USER,
          threadId: f.childId,
          from: { kind: 'agent', catId: TARGET },
          origin: 'stream',
          content: 'Please review via a stream mention.',
          mentions: [REVIEWER],
          extra: { stream: request.extra.stream },
          timestamp: Date.now(),
        });
      }
      const review = await verdict(f, request);
      assert.equal(review.extra.localReviewVerdict.verdict, 'approved');
      assert.equal(review.extra.taskReviewReturn, undefined);
      assert.equal(review.extra.taskReviewRefusal?.reason, reason);
      const wrongSource = await verdict(f, request, 'changes_requested', { id: f.seed.id, threadId: f.source.id });
      assert.equal(wrongSource.extra.taskReviewReturn, undefined);
      assert.equal(wrongSource.extra.taskReviewRefusal, undefined, 'unproven reviews must not disclose an anchor');
      await runProvider(f, TARGET, review, async (headers) => {
        assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
        const read = await f.app.inject({
          method: 'GET',
          url: `/api/callbacks/get-message?messageId=${review.id}`,
          headers,
        });
        assert.equal(read.statusCode, 200, read.body);
        assert.equal(read.json().message.taskReviewRefusal?.reason, reason);
        const result = await publish(f, headers, { content: 'A report from the unbound conversation turn.' });
        const completion = await done(f, headers, result.id);
        assert.equal(completion.statusCode, 409);
        assert.equal(completion.json().error, 'task_result_assignment_changed');
        const refusal = completion.json().taskReviewRefusal;
        assert.equal(refusal?.reason, reason);
        assert.equal(refusal.nextStep, read.json().message.taskReviewRefusal.nextStep);
        assert.match(refusal.nextStep, /A turn woken by this verdict has no Task execution binding/);
        assert.match(
          refusal.nextStep,
          /original Task owner to confirm a native continuation before requesting another review/,
        );
        await f.messages.softDelete(review.id, USER);
        const withdrawn = await done(f, headers, result.id);
        assert.equal(withdrawn.statusCode, 409);
        assert.equal(withdrawn.json().taskReviewRefusal, undefined, 'withdrawn evidence cannot advise a recovery');
      });
    });
  }

  test(`${backend}: review admission waits for teardown and competing starts admit one writer`, options, async (t) => {
    const f = await fixture(t, memory);
    let review;
    let predecessorId;
    await runProvider(f, TARGET, f.seed, async (headers, invocationId) => {
      predecessorId = invocationId;
      const request = await ask(f, headers, 1);
      review = await verdict(f, request);
      assert.equal((await f.handoffs.apply(review.id)).kind, 'waiting');
      await assert.rejects(startAs(f, review, 'before-teardown'), /task_execution_still_running/);
      assert.equal((await f.tasks.get(f.task.id)).executionRef.invocationId, invocationId);
    });
    assert.ok(review);
    const readTurn = f.turns.get.bind(f.turns);
    f.turns.get = async (invocationId) => {
      const turn = await readTurn(invocationId);
      return invocationId === predecessorId ? { ...turn, providerTeardownAt: undefined } : turn;
    };
    try {
      await assert.rejects(startAs(f, review, 'terminal-without-stop-proof'), /task_review_predecessor_unverified/);
    } finally {
      f.turns.get = readTurn;
    }
    await assert.rejects(startAs(f, review, 'wrong-actor', { catId: REVIEWER }), /task_execution_target_mismatch/);
    await assert.rejects(startAs(f, review, 'wrong-tenant', { userId: 'foreign' }), /task_execution_target_mismatch/);
    const starts = await Promise.allSettled([startAs(f, review, 'writer-one'), startAs(f, review, 'writer-two')]);
    assert.equal(starts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
    const winner = starts[0].status === 'fulfilled' ? 'writer-one' : 'writer-two';
    assert.equal((await f.tasks.get(f.task.id)).executionRef.invocationId, winner);
    assert.equal(await startAs(f, review, winner), f.task.id, 'the exact winning invocation may recover its binding');
    await assert.rejects(
      f.handoffs.start(
        review.id,
        { userId: USER, threadId: f.childId, catId: TARGET, invocationId: winner },
        'wrong-parent',
      ),
      /task_review_execution_changed/,
    );
    await assert.rejects(startAs(f, review, 'different-invocation'), /task_review_execution_changed/);
    assert.equal((await f.handoffs.apply(review.id)).kind, 'waiting');
  });

  test(
    `${backend}: a lost acknowledgement of the bind recovers the exact durable invocation before provider startup`,
    options,
    async (t) => {
      const f = await fixture(t, memory);
      const review = await verdict(f, await prepareReview(f));
      const mutate = f.tasks.mutateOrdinaryTask.bind(f.tasks);
      let lostAcknowledgement = false;
      f.tasks.mutateOrdinaryTask = async (command, fence) => {
        const result = await mutate(command, fence);
        if (command.kind === 'bind_successor_execution' && result.kind === 'updated' && !lostAcknowledgement) {
          lostAcknowledgement = true;
          throw new Error('bind response lost after the Task write');
        }
        return result;
      };
      let providerCalls = 0;
      await runProvider(f, TARGET, review, async (_headers, invocationId) => {
        providerCalls += 1;
        assert.equal((await f.tasks.get(f.task.id)).executionRef?.invocationId, invocationId);
      });
      assert.ok(lostAcknowledgement);
      assert.equal(providerCalls, 1);
      assert.equal((await f.handoffs.apply(review.id)).kind, 'refused');
    },
  );

  test(`${backend}: owner ABA fences an otherwise valid queued review`, options, async (t) => {
    const f = await fixture(t, memory);
    const review = await verdict(f, await prepareReview(f));
    await f.tasks.update(f.task.id, { ownerCatId: REVIEWER });
    await f.tasks.update(f.task.id, { ownerCatId: OWNER });
    assert.equal((await f.tasks.get(f.task.id)).ownerRevision, 2);
    assert.equal((await f.handoffs.apply(review.id)).kind, 'refused');
    assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
  });

  test(`${backend}: a typed reply with an unrelated trigger has no Task-write authority`, options, async (t) => {
    const f = await fixture(t, memory);
    const request = await prepareReview(f);
    const unrelated = await f.messages.append({
      threadId: f.childId,
      userId: USER,
      from: { kind: 'user', userId: USER },
      content: 'An unrelated message.',
      mentions: [REVIEWER],
      timestamp: Date.now(),
    });
    const review = await verdict(f, unrelated, 'approved', f.origin, { replyTo: request.id });
    assert.equal(review.replyTo, request.id);
    assert.equal(review.extra.causal.triggerMessageId, unrelated.id);
    assert.equal(review.extra.taskReviewReturn, undefined);
    await runProvider(f, TARGET, review, async (headers) => {
      assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
      const result = await publish(f, headers, { content: 'Result from an ordinary discussion.' });
      assert.equal((await done(f, headers, result.id)).statusCode, 409);
    });
    assert.equal((await f.queue.listAllDurable(f.source.id)).length, 0);
  });

  test(`${backend}: review withdrawal between admission and binding prevents the Task write`, options, async (t) => {
    const f = await fixture(t, memory);
    const review = await verdict(f, await prepareReview(f));
    const mutate = f.tasks.mutateOrdinaryTask.bind(f.tasks);
    f.tasks.mutateOrdinaryTask = async (command, fence) => {
      if (command.kind === 'bind_successor_execution') await f.messages.softDelete(review.id, USER);
      return mutate(command, fence);
    };
    await assert.rejects(startAs(f, review, 'withdrawn-before-bind'), /task_review_authority_mismatch/);
    assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
    assert.equal((await f.queue.listAllDurable(f.source.id)).length, 0);
  });

  test(
    `${backend}: withdrawing the original approval source after binding prevents result commit`,
    options,
    async (t) => {
      const f = await fixture(t, memory);
      const review = await verdict(f, await prepareReview(f));
      await runProvider(f, TARGET, review, async (headers, invocationId) => {
        assert.equal((await f.tasks.get(f.task.id)).executionRef?.invocationId, invocationId);
        const result = await publish(f, headers, { content: 'Final result before the approval was withdrawn.' });
        await f.messages.softDelete(f.origin.id, USER);
        const refusal = await done(f, headers, result.id);
        assert.equal(refusal.statusCode, 409, refusal.body);
        assert.equal(refusal.json().error, 'task_approval_authority_mismatch');
      });
      assert.equal((await f.tasks.get(f.task.id)).ordinaryFinalReport, undefined);
      assert.equal((await f.queue.listAllDurable(f.source.id)).length, 0);
    },
  );
}
