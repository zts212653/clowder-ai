// @ts-check
/**
 * F117 R4 combo test (sol adjudication): scheduled trigger message must pass the
 * canonical ingress fence end-to-end — real reminder template + real createDeliverFn
 * + real PersistedQueueDelivery + real Queue ledger. Nails "source owner == queue
 * owner and enqueue succeeds", which the Phase 4 mock-based tests cannot detect
 * (the R4 reminder merge regression delivered userId 'scheduler' while triggering
 * with triggerUserId, and would have been rejected by the fence in production).
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import Database from 'better-sqlite3';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { PersistedQueueDelivery } from '../../dist/domains/cats/services/agents/invocation/PersistedQueueDelivery.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { DynamicTaskStore } from '../../dist/infrastructure/scheduler/DynamicTaskStore.js';
import { createDeliverFn } from '../../dist/infrastructure/scheduler/delivery.js';
import { GlobalControlStore } from '../../dist/infrastructure/scheduler/GlobalControlStore.js';
import { RunLedger } from '../../dist/infrastructure/scheduler/RunLedger.js';
import { initializeHostSchedulerSchema } from '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js';
import { TaskRunnerV2 } from '../../dist/infrastructure/scheduler/TaskRunnerV2.js';
import { templateRegistry } from '../../dist/infrastructure/scheduler/templates/registry.js';

function noopLog() {
  const noop = () => {};
  return /** @type {any} */ ({
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
    child: () => noopLog(),
  });
}

function socketHarness() {
  return {
    manager: /** @type {any} */ ({
      emitToUser() {},
      broadcastAgentMessage() {},
      broadcastToRoom() {},
    }),
  };
}

describe('scheduled trigger message passes the canonical ingress fence end-to-end', () => {
  let db;
  let ledger;
  let globalControlStore;
  let store;
  let messageStore;
  let queue;
  let runner;
  let drains;
  const ownerUserId = 'user-owner-1';

  beforeEach(() => {
    db = new Database(':memory:');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    globalControlStore = new GlobalControlStore(db);
    store = new DynamicTaskStore(db);
    messageStore = new MessageStore();
    queue = new InvocationQueue();
    drains = [];
    const sockets = socketHarness();
    // RFC §5.1: the scheduler hands its envelope to the one durable-admission component.
    const persistedQueueDelivery = new PersistedQueueDelivery({
      messages: messageStore,
      queue,
      progress: async (entry) => {
        drains.push(entry.threadId);
        return 'started';
      },
    });
    const deliver = createDeliverFn({ messageStore, socketManager: sockets.manager, persistedQueueDelivery });
    runner = new TaskRunnerV2({
      logger: { info: () => {}, error: () => {} },
      ledger,
      globalControlStore,
      deliver,
    });
  });

  test('reminder template → createDeliverFn admits under the trigger owner in one transaction', async () => {
    store.insert(
      {
        id: 'remind-owner-fence',
        templateId: 'reminder',
        trigger: { type: 'once', fireAt: Date.now() + 60_000 },
        params: { message: '喝水', triggerUserId: ownerUserId },
        display: { label: '喝水提醒', category: 'system' },
        deliveryThreadId: 'thread-owner-1',
        enabled: true,
        createdBy: 'opus',
        createdAt: new Date().toISOString(),
      },
      'strict',
    );
    runner.hydrateDynamic(store, templateRegistry);

    await runner.triggerNow('remind-owner-fence', { manual: true });

    // The canonical ingress fence accepted it: queue owner === source owner.
    const entries = queue.list('thread-owner-1', ownerUserId);
    assert.equal(entries.length, 1);
    // Ordinary reminders carry an authenticated owner identity but no private
    // managed-hold continuation proof. Only hold-ball tasks may project strict.
    assert.equal(entries[0].execution.ownerAuthProvenance, 'unknown');

    // The source message was persisted by createDeliverFn with the verified owner.
    const stored = messageStore.getById(entries[0].payload.messageId);
    assert.ok(stored, 'trigger message must be persisted');
    assert.equal(stored.userId, ownerUserId);
    assert.deepEqual(stored.from, { kind: 'system', service: 'scheduler' });
    assert.equal(stored.deliveryStatus, 'queued');
    assert.deepEqual(drains, ['thread-owner-1']);
  });
});
