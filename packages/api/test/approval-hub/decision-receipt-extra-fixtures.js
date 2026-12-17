import { CARD_THREAD, OWNER, SECRET } from './decision-receipt-producer-fixtures.js';

export async function createExtraProducer(producerId) {
  if (producerId !== 'F306') throw new Error(`No real decision receipt fixture for catalog producer ${producerId}`);

  const { InMemoryRuntimeInteractionStore } = await import(
    '../../dist/domains/runtime-interaction/stores/InMemoryRuntimeInteractionStore.js'
  );
  const store = new InMemoryRuntimeInteractionStore();
  const id = 'receipt-runtime';
  await store.createStaged({
    hostEpoch: 'receipt-host',
    now: 100,
    request: {
      version: 1,
      interactionId: id,
      kind: 'approval',
      title: SECRET,
      createdAt: 100,
      owner: { userId: OWNER, threadId: CARD_THREAD, catId: 'codex-sol', invocationId: 'inv' },
      provider: { providerId: 'openai', method: 'item/commandExecution/requestApproval', requestId: 'rpc-receipt' },
      decisions: [
        { id: 'accept', label: 'Allow', outcome: 'accept' },
        { id: 'decline', label: 'Decline', outcome: 'decline' },
      ],
    },
  });
  await store.anchor(
    id,
    'receipt-host',
    { threadId: CARD_THREAD, messageId: 'runtime-card', blockId: 'runtime-block' },
    101,
  );
  const settle = (action) =>
    store.settle({
      interactionId: id,
      hostEpoch: 'receipt-host',
      now: 200,
      terminal: {
        status: action === 'approve' ? 'answered' : 'declined',
        reasonCode: action === 'approve' ? 'answered' : 'user_rejected',
        settledAt: 200,
        response: { kind: 'approval', decisionId: action === 'approve' ? 'accept' : 'decline' },
      },
    });
  const mod = await import(`../../dist/domains/approval-hub/adapters/${producerId}ApprovalAdapter.js`);
  return {
    id,
    adapter: new mod[`${producerId}ApprovalAdapter`](store),
    settle,
  };
}
