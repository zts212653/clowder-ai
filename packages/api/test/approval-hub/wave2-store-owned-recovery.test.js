import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { createTestApprovalIngress, proposedTaskAction } from './helpers.js';

describe('Wave 2 store-owned recovery boundaries', () => {
  it('keeps a staged dispatch holder authoritative across a different-key lineage race', async () => {
    const [{ InvocationRegistry }, { MessageStore }, { ThreadStore }, { InMemoryDispatchProposalStore }, callbacks] =
      await Promise.all([
        import('../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'),
        import('../../dist/domains/cats/services/stores/ports/MessageStore.js'),
        import('../../dist/domains/cats/services/stores/ports/ThreadStore.js'),
        import('../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'),
        import('../../dist/routes/callbacks.js'),
      ]);
    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const source = await threadStore.create('user-1', 'Source');
    const target = await threadStore.create('user-1', 'Target');
    await threadStore.addParticipants(source.id, ['opus']);
    await threadStore.addParticipants(target.id, ['sonnet']);
    const store = new InMemoryDispatchProposalStore();

    let markPublishStarted;
    const publishStarted = new Promise((resolve) => {
      markPublishStarted = resolve;
    });
    let releaseFirstPublish;
    const firstPublishReleased = new Promise((resolve) => {
      releaseFirstPublish = resolve;
    });
    let publishCount = 0;
    const ingress = {
      ...createTestApprovalIngress(),
      async publish(draft, publicationStore) {
        publishCount++;
        if (publishCount === 1) {
          markPublishStarted();
          await firstPublishReleased;
        }
        return createTestApprovalIngress().publish(draft, publicationStore);
      },
    };

    const app = Fastify();
    await app.register(callbacks.callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      threadStore,
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      router: { async *routeExecution() {}, getExecutions: () => [] },
      invocationRecordStore: {
        create: () => ({ outcome: 'created', invocationId: 'inv-0' }),
        update() {},
        get: () => null,
      },
      dispatchProposalStore: store,
      approvalIngress: ingress,
    });
    await app.ready();
    const auth = await registry.create('user-1', 'opus', source.id);
    const request = (clientMessageId) => ({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      payload: {
        threadId: target.id,
        content: '@sonnet\nPlease fix the bug',
        targetCats: ['sonnet'],
        effectClass: 'assign_work',
        proposedAction: proposedTaskAction(),
        clientMessageId,
      },
    });

    try {
      const firstPromise = app.inject(request('dispatch-lineage-a'));
      await publishStarted;
      const overlapping = await app.inject(request('dispatch-lineage-b'));
      assert.equal(overlapping.statusCode, 503);
      assert.equal(overlapping.json().status, 'retryable');
      assert.equal(publishCount, 1, 'overlapping successor must not enter ingress');

      releaseFirstPublish();
      const first = await firstPromise;
      assert.equal(first.statusCode, 200);

      const retry = await app.inject(request('dispatch-lineage-b'));
      assert.equal(retry.statusCode, 200);
      assert.notEqual(retry.json().proposalId, first.json().proposalId);
      assert.equal((await store.get(first.json().proposalId)).status, 'superseded');
    } finally {
      releaseFirstPublish();
      await app.close();
    }
  });
});
