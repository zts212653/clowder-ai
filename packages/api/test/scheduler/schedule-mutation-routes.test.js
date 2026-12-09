import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { DynamicTaskStore } from '../../dist/infrastructure/scheduler/DynamicTaskStore.js';
import { RunLedger } from '../../dist/infrastructure/scheduler/RunLedger.js';
import { ScheduleMutationProposalStore } from '../../dist/infrastructure/scheduler/ScheduleMutationProposalStore.js';
import { initializeHostSchedulerSchema } from '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js';
import { TaskRunnerV2 } from '../../dist/infrastructure/scheduler/TaskRunnerV2.js';
import { templateRegistry } from '../../dist/infrastructure/scheduler/templates/registry.js';
import { scheduleRoutes } from '../../dist/routes/schedule.js';
import { scheduleProposalDecisionRoutes } from '../../dist/routes/schedule-proposal-decision-routes.js';

const OWNER = 'owner-user';

describe('schedule mutation principal routing', () => {
  let app;
  let db;
  let dynamicStore;
  let proposalStore;
  let runner;
  let published;
  let invokeCalls;
  let previousOwnerUserId;

  beforeEach(async () => {
    previousOwnerUserId = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = OWNER;
    db = new Database(':memory:');
    initializeHostSchedulerSchema(db);
    dynamicStore = new DynamicTaskStore(db);
    proposalStore = new ScheduleMutationProposalStore(db);
    invokeCalls = [];
    runner = new TaskRunnerV2({
      logger: { info() {}, error() {} },
      ledger: new RunLedger(db),
      dynamicTaskStore: dynamicStore,
      // Admission is the wake, so the envelope the deliver seam receives IS the observable fact.
      deliver: async (input) => {
        invokeCalls.push(input);
        return 'message-owner-timer';
      },
    });
    published = [];
    const approvalIngress = {
      async publish(draft, store) {
        published.push(draft);
        assert.equal(draft.producerId, 'F139');
        assert.ok(draft.cardBlock.id.includes(draft.canonicalProposalId));
        const envelope = {
          canonicalProposalId: draft.canonicalProposalId,
          sourceFeatureId: draft.producerId,
          ownerUserId: draft.ownerUserId,
          requesterCatId: draft.requesterCatId,
          originRef: draft.originRef,
          approvalCardRef: { threadId: draft.cardThreadId, messageId: `card-${draft.canonicalProposalId}` },
          createdAt: draft.createdAt,
        };
        store.commitEnvelope(draft.canonicalProposalId, envelope);
        return envelope;
      },
    };

    app = Fastify({ logger: false });
    app.decorateRequest('sessionUserId', undefined);
    app.decorateRequest('callbackPrincipal', undefined);
    app.decorateRequest('callbackAuth', undefined);
    app.addHook('preHandler', async (request) => {
      const principal = request.headers['x-test-principal'];
      if (principal === 'cvo') request.sessionUserId = OWNER;
      if (principal === 'cat') {
        const invocation = {
          kind: 'invocation',
          invocationId: 'inv-schedule-1',
          threadId: 'thread-owner',
          userId: OWNER,
          catId: 'codex-sol',
        };
        request.callbackPrincipal = invocation;
        request.callbackAuth = invocation;
      }
    });
    await app.register(scheduleRoutes, {
      taskRunner: runner,
      dynamicTaskStore: dynamicStore,
      templateRegistry,
      ownerUserId: OWNER,
      scheduleMutationProposalStore: proposalStore,
      approvalIngress,
    });
    await app.register(scheduleProposalDecisionRoutes, {
      ownerUserId: OWNER,
      store: proposalStore,
      taskRunner: runner,
      templateRegistry,
      socketManager: { emitToUser() {} },
    });
    await app.ready();
  });

  afterEach(async () => {
    runner.stop();
    await app.close();
    db.close();
    if (previousOwnerUserId === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwnerUserId;
  });

  it('recovers deletion through owner rejection and a fresh genuine cat proposal without reusing approval', async () => {
    const original = {
      id: 'dyn-drift-recovery',
      templateId: 'reminder',
      trigger: { type: 'interval', ms: 60000 },
      params: { message: 'Synthetic reminder', targetCatId: 'codex-sol', triggerUserId: OWNER },
      display: { label: 'Drift recovery', category: 'system' },
      deliveryThreadId: 'thread-owner',
      enabled: true,
      createdBy: 'codex-sol',
      createdAt: '2026-11-09T00:00:00Z',
    };
    dynamicStore.insert(original);
    const propose = () =>
      app.inject({
        method: 'DELETE',
        url: `/api/schedule/tasks/${original.id}`,
        headers: { 'x-test-principal': 'cat' },
      });
    const decide = (id, action) =>
      app.inject({
        method: 'POST',
        url: `/api/schedule-proposals/${id}/${action}`,
        headers: { 'x-test-principal': 'cvo' },
      });
    const oldResponse = await propose();
    assert.equal(oldResponse.statusCode, 202);
    const oldId = oldResponse.json().proposalId;
    const paused = await app.inject({
      method: 'PATCH',
      url: `/api/schedule/tasks/${original.id}`,
      headers: { 'x-test-principal': 'cat' },
      payload: { enabled: false },
    });
    assert.equal(paused.statusCode, 200);
    assert.equal((await decide(oldId, 'approve')).json().code, 'SCHEDULE_TASK_DRIFT');
    assert.equal(proposalStore.getById(oldId).status, 'pending');
    assert.equal((await decide(oldId, 'reject')).statusCode, 200);
    const freshResponse = await propose();
    assert.equal(freshResponse.statusCode, 202);
    const fresh = proposalStore.getById(freshResponse.json().proposalId);
    assert.notEqual(fresh.proposalId, oldId);
    assert.equal(fresh.status, 'pending');
    assert.equal(fresh.mutation.taskSnapshot.enabled, false);
    assert.equal(fresh.requesterCatId, 'codex-sol');
    assert.equal(fresh.publication.state, 'anchored');
    assert.equal(dynamicStore.getById(original.id).enabled, false);
    assert.equal(proposalStore.getById(oldId).mutation.taskSnapshot.enabled, true);
    assert.equal(proposalStore.getById(oldId).effectCheckpoint, undefined);
    assert.equal((await decide(fresh.proposalId, 'approve')).statusCode, 200);
    assert.equal(dynamicStore.getById(original.id), null);
  });

  it('proposes parameter updates without replacing the existing recurring task or touching its live spec', async () => {
    const original = {
      id: 'dyn-existing-parameter-update',
      templateId: 'reminder',
      trigger: { type: 'interval', ms: 60_000 },
      params: { message: 'before', targetCatId: 'codex-sol', triggerUserId: OWNER },
      display: { label: 'Existing reminder', category: 'system' },
      deliveryThreadId: 'thread-owner',
      enabled: true,
      createdBy: 'codex-sol',
      createdAt: '2026-11-05T00:00:00.000Z',
    };
    dynamicStore.insert(original);
    const template = templateRegistry.get(original.templateId);
    runner.registerDynamic(template.createSpec(original.id, original), original.id);
    const before = dynamicStore.getById(original.id);
    const summaries = runner.getTaskSummaries();

    const response = await app.inject({
      method: 'POST',
      url: `/api/schedule/tasks/${original.id}/parameters`,
      headers: { 'x-test-principal': 'cat' },
      payload: { paramsPatch: { message: 'after' } },
    });

    assert.equal(response.statusCode, 202);
    assert.equal(response.json().proposed, true);
    assert.deepEqual(dynamicStore.getById(original.id), before);
    assert.deepEqual(runner.getTaskSummaries(), summaries);
    assert.equal(invokeCalls.length, 0);
    const proposal = proposalStore.getById(response.json().proposalId);
    assert.equal(proposal.mutation.kind, 'update');
    assert.equal(proposal.mutation.taskId, original.id);
    assert.deepEqual(proposal.mutation.taskSnapshot, before);
    assert.deepEqual(proposal.mutation.params, { ...before.params, message: 'after' });
    assert.equal(proposal.publication.state, 'anchored');
  });

  it('validates parameter patches before proposal writes and lets the owner update the original task directly', async () => {
    const original = {
      id: 'dyn-update-validation',
      templateId: 'reminder',
      trigger: { type: 'interval', ms: 60_000 },
      params: { message: 'before', targetCatId: 'codex-sol', triggerUserId: OWNER },
      display: { label: 'Update validation', category: 'system' },
      deliveryThreadId: 'thread-owner',
      enabled: true,
      createdBy: 'codex-sol',
      createdAt: '2026-11-05T00:00:00.000Z',
    };
    dynamicStore.insert(original);
    runner.registerDynamic(templateRegistry.get('reminder').createSpec(original.id, original), original.id);
    const request = (payload, principal = 'cat') =>
      app.inject({
        method: 'POST',
        url: `/api/schedule/tasks/${original.id}/parameters`,
        headers: { 'x-test-principal': principal },
        payload,
      });
    assert.equal((await request({ paramsPatch: { message: 'after' } }, 'none')).statusCode, 401);
    for (const payload of [
      { paramsPatch: {} },
      { paramsPatch: [] },
      { paramsPatch: { message: 42 } },
      { paramsPatch: { triggerUserId: 'other' } },
      { paramsPatch: { unknown: true } },
      { paramsPatch: { message: 'after' }, deliveryThreadId: 'other' },
      { paramsPatch: { targetCatId: 'nonexistent-cat' } },
    ]) {
      assert.equal((await request(payload)).statusCode, 400, JSON.stringify(payload));
    }
    assert.deepEqual(dynamicStore.getById(original.id), original);
    assert.equal(proposalStore.listPending(OWNER).length, 0);
    const updated = await request({ paramsPatch: { message: 'after' } }, 'cvo');
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().proposed, false);
    assert.deepEqual(dynamicStore.getById(original.id), {
      ...original,
      params: { ...original.params, message: 'after' },
    });
    await runner.triggerNow(original.id);
    assert.match(invokeCalls[0].content, /after/);
    assert.equal(proposalStore.listAudit(OWNER)[0].action, 'update');
  });

  it('rejects an unauthenticated create before any task or proposal write', async () => {
    const response = await createReminder();
    assert.equal(response.statusCode, 401);
    assert.equal(dynamicStore.getAll().length, 0);
    assert.equal(proposalStore.listPending(OWNER).length, 0);
    assert.equal(published.length, 0);
  });

  it('lets an authenticated operator create immediately and writes a direct audit', async () => {
    const response = await createReminder('cvo');
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.success, true);
    assert.equal(body.proposed, false);
    assert.equal(dynamicStore.getAll().length, 1);
    assert.equal(proposalStore.listPending(OWNER).length, 0);
    assert.equal(published.length, 0);
    assert.deepEqual(
      proposalStore.listAudit(OWNER).map(({ actorKind, actorId, action, taskId }) => ({
        actorKind,
        actorId,
        action,
        taskId,
      })),
      [{ actorKind: 'cvo', actorId: OWNER, action: 'create', taskId: body.task.id }],
    );
  });

  it('rejects a remote bootstrap session before a direct operator schedule mutation', async () => {
    delete process.env.DEFAULT_OWNER_USER_ID;

    const response = await app.inject({
      method: 'POST',
      url: '/api/schedule/tasks',
      headers: { 'x-test-principal': 'cvo' },
      remoteAddress: '203.0.113.10',
      payload: {
        templateId: 'reminder',
        trigger: { type: 'once', fireAt: Date.now() + 60_000 },
        params: { message: 'stretch' },
        deliveryThreadId: 'thread-owner',
      },
    });

    assert.equal(response.statusCode, 403);
    assert.match(response.json().error, /non-localhost.*DEFAULT_OWNER_USER_ID/);
    assert.equal(dynamicStore.getAll().length, 0);
    assert.equal(proposalStore.listAudit(OWNER).length, 0);
  });

  it('turns a verified cat create into an anchored proposal with zero scheduler effects', async () => {
    const response = await createReminder('cat');
    assert.equal(response.statusCode, 202);
    const body = response.json();
    assert.equal(body.success, true);
    assert.equal(body.proposed, true);
    assert.equal(dynamicStore.getAll().length, 0);
    assert.equal(runner.getTaskSummaries().length, 0);
    assert.equal(published.length, 1);

    const proposal = proposalStore.getById(body.proposalId);
    assert.equal(proposal?.status, 'pending');
    assert.equal(proposal?.publication.state, 'anchored');
    assert.equal(proposal?.mutation.kind, 'create');
    assert.equal(published[0].originRef.kind, 'event');
    assert.equal(published[0].originRef.threadId, 'thread-owner');
  });

  it('preserves a relative once delay on a cat proposal for approval-time rebasing', async () => {
    const response = await createReminder('cat', { type: 'once', delayMs: 600_000 });

    assert.equal(response.statusCode, 202);
    const proposal = proposalStore.getById(response.json().proposalId);
    assert.equal(proposal?.mutation.kind, 'create');
    assert.equal(proposal?.mutation.relativeOnceDelayMs, 600_000);
  });

  it('turns a verified cat delete into a fingerprint-bound proposal and preserves the task', async () => {
    const created = (await createReminder('cvo')).json();
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/schedule/tasks/${created.task.id}`,
      headers: { 'x-test-principal': 'cat' },
    });

    assert.equal(response.statusCode, 202);
    const body = response.json();
    assert.equal(body.proposed, true);
    assert.ok(dynamicStore.getById(created.task.id));
    assert.equal(runner.getTaskSummaries().length, 1);
    const proposal = proposalStore.getById(body.proposalId);
    assert.equal(proposal?.mutation.kind, 'delete');
    assert.match(proposal?.mutation.expectedFingerprint ?? '', /^[a-f0-9]{64}$/);
  });

  it('lets an authenticated operator permanently delete immediately and writes a direct audit', async () => {
    const created = (await createReminder('cvo')).json();
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/schedule/tasks/${created.task.id}`,
      headers: { 'x-test-principal': 'cvo' },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().proposed, false);
    assert.equal(dynamicStore.getById(created.task.id), null);
    assert.equal(
      runner.getTaskSummaries().some((task) => task.id === created.task.id),
      false,
    );
    assert.deepEqual(
      proposalStore.listAudit(OWNER).map(({ actorKind, actorId, action, taskId }) => ({
        actorKind,
        actorId,
        action,
        taskId,
      })),
      [
        { actorKind: 'cvo', actorId: OWNER, action: 'create', taskId: created.task.id },
        { actorKind: 'cvo', actorId: OWNER, action: 'delete', taskId: created.task.id },
      ],
    );
  });

  it('keeps cat pause/resume direct under the strict principal and audits both effects', async () => {
    const created = (await createReminder('cvo')).json();
    for (const enabled of [false, true]) {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/schedule/tasks/${created.task.id}`,
        headers: { 'x-test-principal': 'cat' },
        payload: { enabled },
      });
      assert.equal(response.statusCode, 200);
    }
    assert.deepEqual(
      proposalStore.listAudit(OWNER).map((entry) => entry.action),
      ['create', 'pause', 'resume'],
    );
  });

  it('restores private hold owner authentication provenance when a paused timer is resumed', async () => {
    const fireAt = Date.now() + 60_000;
    dynamicStore.insert(
      {
        id: 'hold-ball-resume-owner',
        templateId: 'reminder',
        trigger: { type: 'once', fireAt },
        params: {
          message: 'resume owner work',
          targetCatId: 'codex-sol',
          triggerUserId: OWNER,
          holdLifecycle: { mode: 'timer', status: 'active' },
        },
        display: { label: 'Owner timer', category: 'system' },
        deliveryThreadId: 'thread-owner',
        enabled: false,
        createdBy: 'hold-ball:codex-sol',
        createdAt: new Date(fireAt - 10_000).toISOString(),
      },
      'strict',
    );

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/schedule/tasks/hold-ball-resume-owner',
      headers: { 'x-test-principal': 'cat' },
      payload: { enabled: true },
    });

    assert.equal(response.statusCode, 200, response.body);
    await runner.triggerNow('hold-ball-resume-owner', { manual: true });
    assert.equal(invokeCalls[0].sourceCategory, 'scheduled');
    assert.equal(invokeCalls[0].ownerAuthProvenance, 'strict', 'a resumed hold keeps its private owner proof');
    assert.equal(invokeCalls[0].priority, 'urgent');
  });

  function createReminder(principal, trigger = { type: 'once', fireAt: Date.now() + 60_000 }) {
    return app.inject({
      method: 'POST',
      url: '/api/schedule/tasks',
      ...(principal ? { headers: { 'x-test-principal': principal } } : {}),
      payload: {
        templateId: 'reminder',
        trigger,
        params: { message: 'stretch' },
        deliveryThreadId: 'thread-owner',
      },
    });
  }
});
