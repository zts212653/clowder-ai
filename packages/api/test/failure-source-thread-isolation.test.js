import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { bindQueueInvocationSourceForCat } from '../dist/domains/cats/services/agents/invocation/invocation-trigger-source.js';
import { commitRecoveredFailedResponse } from '../dist/routes/callback-a2a-trigger.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';
import { taskNativeCallbackFixture } from './helpers/task-native-callback-fixture.js';

const owned = ownedRedisFixture('failure-thread-source');

async function mixedFailure(t, backend, excluded) {
  const inputs = [];
  const evidenceStore = {
    search: async () => [],
    getByAnchor: async () => null,
    readMessagePassageState: () => ({ current: true, suppressThreadTitle: false }),
    searchMessagePassages: async () => ({
      passages: inputs.map((m) => ({
        docAnchor: `thread-${m.threadId}`,
        passageId: `msg-${m.id}`,
        threadId: m.threadId,
        messageId: m.id,
        content: m.content,
        match: 'lexical',
      })),
      meta: { effectiveMode: 'lexical', candidateLimit: 2000, truncated: false, freshness: 'unknown' },
    }),
  };
  const f = await taskNativeCallbackFixture(
    t,
    backend === 'redis' ? owned.client(`${randomUUID()}:`) : undefined,
    undefined,
    { evidenceStore },
  );
  for (const cross of [false, true])
    inputs.push(
      await f.messages.append({
        from: { kind: 'agent', catId: 'codex' },
        userId: 'native-user',
        threadId: f.home.id,
        content: `Original ${cross ? 'cross-post' : 'local'} work`,
        mentions: ['opus'],
        timestamp: 100 + inputs.length,
        lifecycle: { kind: 'input', orderKey: String(100 + inputs.length) },
        ...(cross ? { extra: { crossPost: { sourceThreadId: f.child.id, sourceInvocationId: 'cross-parent' } } } : {}),
      }),
    );
  inputs.push(
    await f.messages.append({
      from: { kind: 'agent', catId: 'codex' },
      userId: 'native-user',
      threadId: f.home.id,
      content: 'Original failure report must not return recursively',
      mentions: ['opus'],
      deliveryStatus: 'queued',
      ...(excluded === 'whisper' ? { visibility: 'whisper', whisperTo: ['opus'] } : {}),
      timestamp: 102,
      lifecycle: { kind: 'input', orderKey: '102' },
    }),
  );
  const receipt = (m) => ({
    triggerMessageId: m.id,
    callerCatId: 'codex',
    ownerAuthProvenance: 'strict',
    isFailureReport: false,
  });
  const response = await f.messages.append({
    from: { kind: 'agent', catId: 'opus' },
    userId: 'native-user',
    threadId: f.home.id,
    content: '',
    mentions: [],
    timestamp: 110,
    replyTo: inputs[0].id,
    extra: {
      a2aFailureReturn: { ...receipt(inputs[0]), parentInvocationId: 'local-parent' },
      coveredA2AFailureReturns: [receipt(inputs[1]), { ...receipt(inputs[2]), isFailureReport: !excluded }],
    },
    lifecycle: {
      kind: 'response',
      orderKey: '110',
      invocationId: 'failed-child',
      targetId: 'opus',
      inputEntryIds: ['local-entry', 'cross-entry', 'failure-report-entry'],
      inputMessageIds: inputs.map((m) => m.id),
      status: 'processing',
      startedAt: 110,
    },
  });
  for (const m of inputs)
    await f.messages.advanceLifecycleInputDispatch(m.id, {
      kind: 'input',
      orderKey: m.lifecycle.orderKey,
      targetId: 'opus',
      phase: 'dispatched',
      statusMessageId: response.id,
      dispatchedAt: 110,
    });
  if (excluded === 'canceled') await f.messages.markCanceled(inputs[2].id);
  if (excluded === 'deleted') await f.messages.softDelete(inputs[2].id, 'native-user');
  if (excluded === 'canceled') assert.equal((await f.messages.getById(inputs[2].id)).deliveryStatus, 'canceled');
  const recover = async () =>
    commitRecoveredFailedResponse(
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
      await f.messages.getById(response.id),
      {
        invocationId: 'failed-child',
        status: 'failed',
        completedAt: 120,
        reason: 'provider_error',
        content: '',
        mentions: [],
        extra: response.extra,
        replyTo: response.replyTo,
      },
    );
  await recover();
  if (excluded === 'after-admission-deleted') await f.messages.softDelete(inputs[2].id, 'native-user');
  if (excluded === 'after-admission-canceled') await f.messages.markCanceled(inputs[2].id);
  if (excluded?.startsWith('after-admission-')) await recover();
  const actors = [];
  for (const [index, thread] of [f.home, f.child].entries()) {
    const [entry] = await f.queue.listAllDurable(thread.id);
    assert.ok(entry, 'the real recovery transaction admitted this exact local/cross-thread wake');
    const source = await bindQueueInvocationSourceForCat(entry, 'codex', f.messages);
    const auth = await f.registry.create(
      'native-user',
      'codex',
      thread.id,
      undefined,
      undefined,
      undefined,
      undefined,
      'strict',
      undefined,
      undefined,
      source,
    );
    const task =
      index === 0
        ? f.task
        : await f.tasks.create({
            userId: 'native-user',
            threadId: thread.id,
            createdBy: 'codex',
            ownerCatId: 'codex',
            title: 'Existing cross-thread home work',
            why: 'Keep original work',
          });
    const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
    actors.push({
      entry,
      source,
      task,
      search: () =>
        f.app.inject({ headers, url: '/api/callbacks/search-evidence?q=original&mode=lexical&resultUnit=message' }),
      why: (why) =>
        f.app.inject({
          method: 'POST',
          headers,
          url: '/api/callbacks/update-task',
          payload: { taskId: task.id, expectedOwnerRevision: 0, why },
        }),
    });
  }
  return { ...f, inputs, actors };
}

for (const backend of ['memory', 'redis'])
  for (const withdrawal of ['deleted', 'canceled']) {
    test(`${backend}: a ${withdrawal} source after admission stays bound through real recovery replay and refuses continuation`, async (t) => {
      const f = await mixedFailure(t, backend, `after-admission-${withdrawal}`);
      const [local, cross] = f.actors;
      assert.deepEqual(local.entry.execution.failureReturnSourceMessageIdsByCat.codex, [
        f.inputs[0].id,
        f.inputs[2].id,
      ]);
      assert.deepEqual(
        local.source.persistentSourceCoords.map((c) => c.sourceMessageId),
        [f.inputs[0].id, f.inputs[2].id],
      );
      assert.equal((await local.search()).statusCode, 403);
      assert.equal((await local.why('Must not drop the revoked admitted ID')).statusCode, 409);
      assert.equal((await f.tasks.get(local.task.id)).why, 'Keep original WIP');
      assert.equal((await cross.search()).statusCode, 200);
      assert.equal((await cross.why('Unrelated cross-thread work remains valid')).statusCode, 200);
    });
  }

for (const backend of ['memory', 'redis']) {
  test(`${backend}: an unannotated failed-response Queue row never guesses a new input grant`, async (t) => {
    const f = await mixedFailure(t, backend);
    const row = structuredClone(f.actors[0].entry);
    delete row.execution.failureReturnSourceMessageIdsByCat;
    await assert.rejects(bindQueueInvocationSourceForCat(row, 'codex', f.messages), /no persisted caller input/);
  });
}

for (const backend of ['memory', 'redis'])
  for (const excluded of ['canceled', 'whisper', 'deleted']) {
    test(`${backend}: a valid local return ignores a ${excluded} local input excluded before recovery admission`, async (t) => {
      const f = await mixedFailure(t, backend, excluded);
      const local = f.actors[0],
        cross = f.actors[1];
      assert.deepEqual(local.entry.execution.failureReturnSourceMessageIdsByCat.codex, [f.inputs[0].id]);
      const searched = await local.search(),
        updated = await local.why('Only the actually admitted source authorizes this');
      assert.deepEqual([searched.statusCode, updated.statusCode], [200, 200], `${searched.body}\n${updated.body}`);
      assert.deepEqual(
        local.source.persistentSourceCoords.map((c) => c.sourceMessageId),
        [f.inputs[0].id],
      );
      await f.messages.softDelete(f.inputs[0].id, 'native-user');
      assert.equal((await local.search()).statusCode, 403);
      assert.equal((await local.why('Must not commit')).statusCode, 409);
      assert.equal((await f.tasks.get(local.task.id)).why, 'Only the actually admitted source authorizes this');
      assert.equal((await cross.search()).statusCode, 200);
      assert.equal((await cross.why('Independent origin remains authorized')).statusCode, 200);
    });
  }

for (const backend of ['memory', 'redis'])
  for (const withdrawn of [0, 1, 2]) {
    test(`${backend}: same cat's local and cross-thread failure wakes remain independent when ${['local', 'cross', 'non-returned failure-report'][withdrawn]} input is withdrawn`, async (t) => {
      const f = await mixedFailure(t, backend);
      for (const actor of f.actors) {
        const search = await actor.search(),
          why = await actor.why('Legal original continuation');
        assert.deepEqual([search.statusCode, why.statusCode], [200, 200], `${search.body}\n${why.body}`);
      }
      await f.messages.softDelete(f.inputs[withdrawn].id, 'native-user');
      const observations = [];
      for (const [index, actor] of f.actors.entries()) {
        const search = await actor.search(),
          why = await actor.why('Unaffected continuation');
        observations.push({
          search: search.statusCode,
          why: why.statusCode,
          persistedWhy: (await f.tasks.get(actor.task.id)).why,
        });
        assert.ok(await f.messages.getById(f.inputs[index].id));
      }
      assert.deepEqual(
        observations,
        [0, 1].map((index) =>
          index === withdrawn
            ? { search: 403, why: 409, persistedWhy: 'Legal original continuation' }
            : { search: 200, why: 200, persistedWhy: 'Unaffected continuation' },
        ),
      );
      assert.deepEqual(
        f.actors[0].source.persistentSourceCoords.map((c) => c.sourceMessageId),
        [f.inputs[0].id],
      );
      assert.equal(f.actors[1].source.persistentSourceCoords.sourceMessageId, f.inputs[1].id);
    });
  }
