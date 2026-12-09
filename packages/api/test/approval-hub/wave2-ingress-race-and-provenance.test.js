import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { createTestApprovalIngress, proposedTaskAction } from './helpers.js';

describe('F193 concurrent dispatch publication', () => {
  it('keeps the post-create dedup loser retryable until the winner is anchored', async () => {
    const { InvocationRegistry } = await import(
      '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    const { MessageStore } = await import('../../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { ThreadStore } = await import('../../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { InMemoryDispatchProposalStore } = await import(
      '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'
    );
    const { callbacksRoutes } = await import('../../dist/routes/callbacks.js');

    class ConcurrentDispatchStore extends InMemoryDispatchProposalStore {
      winningResult;

      async findByClientMessageId() {
        return null;
      }

      async create(input) {
        if (this.winningResult) {
          return {
            proposal: await this.get(this.winningResult.proposal.proposalId),
            supersededProposals: [],
          };
        }
        this.winningResult = await super.create(input);
        return this.winningResult;
      }
    }

    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const source = await threadStore.create('user-1', 'Source');
    const target = await threadStore.create('user-1', 'Target');
    await threadStore.addParticipants(source.id, ['opus']);
    await threadStore.addParticipants(target.id, ['sonnet']);
    const store = new ConcurrentDispatchStore();

    let publishStarted;
    const started = new Promise((resolve) => {
      publishStarted = resolve;
    });
    let releasePublish;
    const canPublish = new Promise((resolve) => {
      releasePublish = resolve;
    });
    const ingress = {
      ...createTestApprovalIngress(),
      async publish(draft, publicationStore) {
        publishStarted();
        await canPublish;
        return createTestApprovalIngress().publish(draft, publicationStore);
      },
    };

    const app = Fastify();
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
      approvalIngress: ingress,
    });
    await app.ready();
    const auth = await registry.create('user-1', 'opus', source.id);
    const request = {
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      payload: {
        threadId: target.id,
        content: '@sonnet\nPlease fix the bug',
        targetCats: ['sonnet'],
        effectClass: 'assign_work',
        proposedAction: proposedTaskAction(),
        clientMessageId: 'dispatch-concurrent-staged',
      },
    };

    try {
      const winnerPromise = app.inject(request);
      await started;

      const loser = await app.inject(request);
      assert.equal(loser.statusCode, 503, 'staged winner must not be returned as proposal_exists');
      assert.equal(loser.json().status, 'retryable');
      assert.equal(loser.headers['retry-after'], '1');

      releasePublish();
      const winner = await winnerPromise;
      assert.equal(winner.statusCode, 200);

      const anchoredRetry = await app.inject(request);
      assert.equal(anchoredRetry.statusCode, 200);
      assert.equal(anchoredRetry.json().status, 'proposal_exists');
      assert.equal(anchoredRetry.json().proposalId, winner.json().proposalId);
    } finally {
      await app.close();
    }
  });
});
