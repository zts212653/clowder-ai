/**
 * F167 — the system-origin exemption, exercised through real callback routes.
 *
 * Why this file exists (@codex-luna PR #1349 P2, and the clowder-ai maintainer on #1347):
 * approval-ingress.test.js proves the exemption against FABRICATED drafts. A fabricated
 * draft cannot show that a producer's real adapter ever puts the scheduler's wake row into
 * originRef — and that gap already produced a wrong test once: the original negative case
 * asserted rejection for F128, a producer that DOES bind, so it pinned a regression of the
 * very 500 this branch removes, and its green read as confirmation.
 *
 * So nothing here is constructed at the ingress boundary. Each case drives the real HTTP
 * route, authenticated by a real InvocationRegistry record, whose origin trigger is a real
 * scheduler wake row appended the way infrastructure/scheduler/delivery.ts appends it.
 *
 * Host producers publish through ApprovalIngress. Plugin producers forward the authenticated wake coordinate; their private publication and eligibility are tested in the plugin.
 */

import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { proposedTaskAction } from './helpers.js';
import {
  appendSchedulerWakeRow,
  assertAnchoredToWakeRow,
  CAT,
  load,
  OWNER,
  post,
  schedulerWokenAuth,
  socket,
} from './scheduler-origin-callback-fixtures.js';

describe('F167 scheduler-origin exemption over real callback routes', () => {
  it('F225 — a timer-woken session can hand off (the exact failure this branch removes)', async () => {
    const { InvocationRegistry } = await load('domains/cats/services/agents/invocation/InvocationRegistry');
    const { MessageStore } = await load('domains/cats/services/stores/ports/MessageStore');
    const { InMemorySessionHandoffProposalStore } = await load(
      'domains/cats/services/stores/ports/SessionHandoffProposalStore',
    );
    const { callbacksRoutes } = await load('routes/index');

    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const store = new InMemorySessionHandoffProposalStore();
    const session = { id: 'sess_active', status: 'active', catId: CAT, threadId: 'thread_1', userId: OWNER };

    const app = Fastify();
    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      socketManager: socket(),
      handoffProposalStore: store,
      sessionChainStore: {
        getActive: async (catId, threadId) =>
          catId === session.catId && threadId === session.threadId ? session : null,
      },
      evidenceStore: { ingestRaw() {}, search: () => [] },
      markerQueue: { enqueue() {} },
      reflectionService: { reflect() {} },
    });
    await app.ready();

    try {
      const wake = await appendSchedulerWakeRow(messageStore, 'thread_1');
      const auth = await schedulerWokenAuth(registry, 'thread_1', wake.id);

      const res = await post(app, '/api/callbacks/propose-session-handoff', auth, {
        done: 'ran long enough to be driven by the timer',
        nextSteps: 'hand the rest to the next session',
      });

      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().status, 'pending');
      await assertAnchoredToWakeRow(store, res.json().proposalId, 'thread_1', wake);
    } finally {
      await app.close();
    }
  });

  it('F128 — a scheduler-woken turn can propose a thread', async () => {
    const { InvocationRegistry } = await load('domains/cats/services/agents/invocation/InvocationRegistry');
    const { MessageStore } = await load('domains/cats/services/stores/ports/MessageStore');
    const { ThreadStore } = await load('domains/cats/services/stores/ports/ThreadStore');
    const { InMemoryProposalStore } = await load('domains/cats/services/stores/ports/ProposalStore');
    const { callbacksRoutes } = await load('routes/index');

    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const store = new InMemoryProposalStore();
    const source = await threadStore.create(OWNER, 'Source');

    const app = Fastify();
    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      socketManager: socket(),
      threadStore,
      proposalStore: store,
      evidenceStore: { ingestRaw() {}, search: () => [] },
      markerQueue: { enqueue() {} },
      reflectionService: { reflect() {} },
    });
    await app.ready();

    try {
      const wake = await appendSchedulerWakeRow(messageStore, source.id);
      const auth = await schedulerWokenAuth(registry, source.id, wake.id);

      const res = await post(app, '/api/callbacks/propose-thread', auth, {
        title: 'Split the timer-driven work out',
        reason: 'The wake turn found a second track worth its own thread',
      });

      assert.equal(res.statusCode, 200, res.body);
      await assertAnchoredToWakeRow(store, res.json().proposalId, source.id, wake);
    } finally {
      await app.close();
    }
  });

  it('F193 — a scheduler-woken turn can propose a cross-thread dispatch', async () => {
    const { ApprovalIngress } = await load('domains/approval-hub/ApprovalIngress');
    const { InvocationRegistry } = await load('domains/cats/services/agents/invocation/InvocationRegistry');
    const { MessageStore } = await load('domains/cats/services/stores/ports/MessageStore');
    const { ThreadStore } = await load('domains/cats/services/stores/ports/ThreadStore');
    const { InMemoryDispatchProposalStore } = await load('domains/approval-hub/stores/ports/IDispatchProposalStore');
    const { callbacksRoutes } = await load('routes/callbacks');

    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const store = new InMemoryDispatchProposalStore();
    const source = await threadStore.create(OWNER, 'Source');
    const target = await threadStore.create(OWNER, 'Target');
    await threadStore.addParticipants(source.id, [CAT]);
    await threadStore.addParticipants(target.id, ['sonnet']);

    const app = Fastify();
    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      threadStore,
      socketManager: socket(),
      router: { async *routeExecution() {}, getExecutions: () => [] },
      invocationRecordStore: { create: () => ({ outcome: 'created' }), update() {}, get: () => null },
      dispatchProposalStore: store,
      approvalIngress: new ApprovalIngress({ messageStore, socketManager: socket() }),
    });
    await app.ready();

    try {
      const wake = await appendSchedulerWakeRow(messageStore, source.id);
      const auth = await schedulerWokenAuth(registry, source.id, wake.id);

      const res = await post(app, '/api/callbacks/post-message', auth, {
        threadId: target.id,
        content: '@sonnet\nThe timer woke me and this needs another pair of paws',
        targetCats: ['sonnet'],
        effectClass: 'assign_work',
        proposedAction: proposedTaskAction(),
        clientMessageId: 'f167-scheduler-origin-dispatch',
      });

      assert.equal(res.statusCode, 200, res.body);
      const [proposal] = await store.listPendingByUser(OWNER);
      assert.ok(proposal, 'the dispatch intercept must have created a proposal');
      await assertAnchoredToWakeRow(store, proposal.proposalId, source.id, wake);
    } finally {
      await app.close();
    }
  });

  for (const { feature, action, register, body, result, expected } of [
    {
      feature: 'F231',
      action: 'profile.propose',
      expected: 200,
      async register(app, provider, registry) {
        const { registerCallbackAuthHook } = await load('routes/callback-auth-prehandler');
        const { registerProfileProposalPluginCapture } = await import(
          '../../.tmp/integration-tests/routes/memory/profile-proposal-plugin-routes.mjs'
        );
        registerCallbackAuthHook(app, registry);
        registerProfileProposalPluginCapture(app, provider, registry, () => {});
      },
      body: {
        afterContent: 'New profile',
        rationale: 'Observed during timer turn',
        signalKind: 'cat-declared',
        clientRequestId: 'scheduler-profile',
      },
      result: {
        proposalId: 'profile-on-wake',
        status: 'pending',
        messageId: 'profile-card',
        diff: {
          beforeRevision: '',
          afterRevision: 'sha256:' + 'a'.repeat(64),
          identical: false,
          initialWrite: true,
          addedLineCount: 1,
          removedLineCount: 0,
          hunkCount: 1,
          unifiedDiff: '+New profile',
        },
      },
    },
    {
      feature: 'F260',
      action: 'entity.propose',
      expected: 200,
      async register(app, provider, registry) {
        const { entityProposalPluginRoutes } = await import(
          '../../.tmp/integration-tests/routes/memory/entity-proposal-plugin-routes.mjs'
        );
        await app.register(entityProposalPluginRoutes, { provider, registry });
      },
      body: {
        entityId: 'concept:hold-ball-wake',
        entityType: 'concept',
        canonicalName: 'Hold-ball wake',
        aliases: ['持球唤醒'],
        stance: 'endorsed',
        visibilityScope: 'workspace',
        provenance: [{ source: 'f167-scheduler-origin' }],
        rationale: 'Named during timer turn',
        clientRequestId: 'scheduler-entity',
      },
      result: { proposalId: 'entity-on-wake', status: 'pending', entityId: 'concept:hold-ball-wake' },
    },
    {
      feature: 'F221',
      action: 'taste.propose',
      expected: 409,
      async register(app, provider, registry) {
        const { tasteProposalPluginRoutes } = await import(
          '../../.tmp/integration-tests/routes/memory/taste-proposal-plugin-routes.mjs'
        );
        await app.register(tasteProposalPluginRoutes, { provider, registry });
      },
      body: {
        scene: 'Scheduled turn',
        quote: 'Wake row is a system source',
        tags: ['cognitive-honesty'],
        dimension: 'cognitive-honesty',
        privacy: 'public',
        clientRequestId: 'scheduler-taste',
      },
      result: { statusCode: 409, error: 'origin_not_eligible' },
    },
  ]) {
    it(
      feature + ' forwards the authentic scheduler wake coordinate to the plugin and preserves its HTTP result',
      async (t) => {
        const { InvocationRegistry } = await load('domains/cats/services/agents/invocation/InvocationRegistry');
        const { MessageStore } = await load('domains/cats/services/stores/ports/MessageStore');
        const registry = new InvocationRegistry();
        const wake = await appendSchedulerWakeRow(new MessageStore(), 'thread_1');
        const auth = await schedulerWokenAuth(registry, 'thread_1', wake.id);
        const app = Fastify();
        t.after(() => app.close());
        let forwarded = 0;
        await register(
          app,
          {
            async attempt(command, caller) {
              await caller.assertCurrent();
              assert.equal(command.operation, action);
              assert.equal(command.input.clientRequestId, body.clientRequestId);
              assert.equal(caller.originTriggerMessageId, wake.id);
              assert.equal(caller.userId, OWNER);
              assert.equal(caller.threadId, wake.threadId);
              assert.equal(caller.invocationId, auth.invocationId);
              forwarded++;
              return { status: 'returned', value: result };
            },
          },
          registry,
        );
        const slug = { F231: 'profile-update', F260: 'entity', F221: 'taste' }[feature];
        const response = await post(app, '/api/callbacks/propose-' + slug, auth, body);
        assert.equal(response.statusCode, expected, response.body);
        assert.deepEqual(response.json(), expected === 409 ? { error: result.error } : result);
        assert.equal(forwarded, 1);
      },
    );
  }
});
