import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { canonicalTestMessageInput } from '../helpers/message-from-fixtures.js';
import { proposedTaskAction } from './helpers.js';

describe('staged recovery origin preservation', () => {
  let ApprovalCardCommittedError;
  let ApprovalIngress;
  let InvocationRegistry;
  let MessageStore;
  let ThreadStore;
  let callbacksRoutes;
  let InMemoryDispatchProposalStore;
  const apps = [];

  beforeEach(async () => {
    ({ ApprovalCardCommittedError, ApprovalIngress } = await import(
      '../../dist/domains/approval-hub/ApprovalIngress.js'
    ));
    ({ InvocationRegistry } = await import('../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'));
    ({ MessageStore } = await import('../../dist/domains/cats/services/stores/ports/MessageStore.js'));
    ({ ThreadStore } = await import('../../dist/domains/cats/services/stores/ports/ThreadStore.js'));
    ({ callbacksRoutes } = await import('../../dist/routes/callbacks.js'));
    ({ InMemoryDispatchProposalStore } = await import(
      '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'
    ));
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('F193 keeps the original originRef when a same-thread retry arrives from a later invocation', async () => {
    const store = new InMemoryDispatchProposalStore();
    const envelopes = [];
    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const source = await threadStore.create('user-1', 'Source');
    const target = await threadStore.create('user-1', 'Target');
    await threadStore.addParticipants(source.id, ['opus']);
    await threadStore.addParticipants(target.id, ['sonnet']);
    const originA = await messageStore.append(
      canonicalTestMessageInput({
        userId: 'user-1',
        catId: 'opus',
        threadId: source.id,
        content: 'Origin A',
        mentions: [],
        timestamp: Date.now() - 2000,
      }),
    );
    const originB = await messageStore.append(
      canonicalTestMessageInput({
        userId: 'user-1',
        catId: 'opus',
        threadId: source.id,
        content: 'Origin B',
        mentions: [],
        timestamp: Date.now() - 1000,
      }),
    );

    const app = Fastify();
    apps.push(app);
    let commitCount = 0;
    const originalCommit = store.commitEnvelope.bind(store);
    store.commitEnvelope = (proposalId, envelope) => {
      envelopes.push(envelope);
      commitCount++;
      if (commitCount === 1) {
        throw new Error('simulated commitEnvelope failure');
      }
      return originalCommit(proposalId, envelope);
    };

    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      threadStore,
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      router: {
        async *routeExecution() {
          yield* [];
        },
        getExecutions: () => [],
      },
      invocationRecordStore: {
        create: () => ({ outcome: 'created', invocationId: 'inv-0' }),
        update() {},
        get: () => null,
      },
      dispatchProposalStore: store,
      approvalIngress: new ApprovalIngress({
        messageStore,
        socketManager: { broadcastToRoom() {}, emitToUser() {} },
      }),
    });
    await app.ready();

    const firstAuth = await registry.create('user-1', 'opus', source.id, undefined, undefined, undefined, originA.id);
    const payload = {
      threadId: target.id,
      content: '@sonnet\nPlease fix the bug',
      targetCats: ['sonnet'],
      effectClass: 'assign_work',
      proposedAction: proposedTaskAction(),
      clientMessageId: 'dispatch-origin-preserve',
    };

    await app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: {
        'x-invocation-id': firstAuth.invocationId,
        'x-callback-token': firstAuth.callbackToken,
      },
      payload,
    });
    const pending = await store.listPendingByUser('user-1');
    assert.equal(pending.length, 1, 'first attempt must leave exactly one staged proposal');
    const publication = await store.getPublication(pending[0].proposalId);
    assert.equal(publication?.state, 'staged', 'first attempt must leave the proposal staged');
    const retryAuth = await registry.create('user-1', 'opus', source.id, undefined, undefined, undefined, originB.id);

    const retry = await app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: {
        'x-invocation-id': retryAuth.invocationId,
        'x-callback-token': retryAuth.callbackToken,
      },
      payload,
    });
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(envelopes[0].originRef, {
      kind: 'message',
      threadId: source.id,
      messageId: originA.id,
    });
    assert.deepEqual(envelopes[1].originRef, envelopes[0].originRef);
  });
});
