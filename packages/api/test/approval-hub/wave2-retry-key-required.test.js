import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { proposedTaskAction } from './helpers.js';

describe('Wave 2 producer retry identity gate', () => {
  let callbacksRoutes;
  let InMemoryDispatchProposalStore;
  let InvocationRegistry;
  let MessageStore;
  let ThreadStore;
  const apps = [];

  beforeEach(async () => {
    ({ callbacksRoutes } = await import('../../dist/routes/callbacks.js'));
    ({ InMemoryDispatchProposalStore } = await import(
      '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'
    ));
    ({ InvocationRegistry } = await import('../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'));
    ({ MessageStore } = await import('../../dist/domains/cats/services/stores/ports/MessageStore.js'));
    ({ ThreadStore } = await import('../../dist/domains/cats/services/stores/ports/ThreadStore.js'));
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('F193 assign_work rejects missing clientMessageId before dispatch store mutation', async () => {
    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const source = await threadStore.create('user-1', 'Source');
    const target = await threadStore.create('user-1', 'Target');
    await threadStore.addParticipants(source.id, ['opus']);
    await threadStore.addParticipants(target.id, ['sonnet']);
    const auth = await registry.create('user-1', 'opus', source.id);
    const store = new InMemoryDispatchProposalStore();
    let publishCalls = 0;
    const app = Fastify();
    apps.push(app);
    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      threadStore,
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      router: { async *routeExecution() {}, getExecutions: () => [] },
      invocationRecordStore: { create: () => ({ outcome: 'created' }), update() {}, get: () => null },
      dispatchProposalStore: store,
      approvalIngress: { publish: async () => publishCalls++ },
    });
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      payload: {
        threadId: target.id,
        content: '@sonnet\nPlease take this work',
        targetCats: ['sonnet'],
        effectClass: 'assign_work',
        proposedAction: proposedTaskAction(),
      },
    });

    assert.equal(response.statusCode, 400);
    assert.equal((await store.listPendingByUser('user-1')).length, 0);
    assert.equal(publishCalls, 0);
  });
});
