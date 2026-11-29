import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { PersistedQueueDelivery } from '../../dist/domains/cats/services/agents/invocation/PersistedQueueDelivery.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { applyMigrations } from '../../dist/domains/memory/schema.js';
import { DynamicTaskStore } from '../../dist/infrastructure/scheduler/DynamicTaskStore.js';
import { createDeliverFn } from '../../dist/infrastructure/scheduler/delivery.js';
import { RunLedger } from '../../dist/infrastructure/scheduler/RunLedger.js';
import { ScheduleMutationProposalStore } from '../../dist/infrastructure/scheduler/ScheduleMutationProposalStore.js';
import { TaskRunnerV2 } from '../../dist/infrastructure/scheduler/TaskRunnerV2.js';
import { reminderTemplate } from '../../dist/infrastructure/scheduler/templates/reminder.js';

const hour = 3_600_000;
const epoch = Date.parse('2026-11-18T08:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const templates = { get: () => reminderTemplate };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, interval, now = epoch) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  const db = new Database(':memory:');
  applyMigrations(db);
  const store = new DynamicTaskStore(db);
  const ledger = new RunLedger(db);
  const mutations = new ScheduleMutationProposalStore(db);
  const delivered = [];
  const def = {
    id: 'dyn-reminder',
    templateId: 'reminder',
    trigger: { type: 'interval', ms: interval },
    params: { message: '定时提醒', targetCatId: 'opus', triggerUserId: 'fixture-user' },
    deliveryThreadId: 'fixture-thread',
    display: { label: '定时提醒', category: 'system' },
    enabled: true,
    createdAt: iso(epoch - interval),
    createdBy: 'fixture-user',
  };
  let runner;
  const sinks = { deliver: async (opts) => String(delivered.push(opts)) };
  t.after(() => {
    runner?.stop();
    db.close();
  });
  return {
    def,
    store,
    delivered,
    ledger,
    sinks,
    mutations,
    start(hydrate = true) {
      runner?.stop();
      runner = new TaskRunnerV2({
        ledger,
        dynamicTaskStore: store,
        logger: { info() {}, error() {} },
        deliver: sinks.deliver,
      });
      if (hydrate) assert.equal(runner.hydrateDynamic(store, templates), 1);
      runner.start();
      return runner;
    },
    unregister() {
      assert.equal(runner.unregister(def.id), true);
    },
    auditEnabled(enabled) {
      assert.equal(
        mutations.setTaskEnabledWithAudit(def.id, enabled, {
          auditId: `enable-${Date.now()}`,
          ownerUserId: 'fixture-user',
          actorKind: 'cvo',
          actorId: 'fixture-user',
          action: enabled ? 'resume' : 'pause',
          taskId: def.id,
          detail: {},
          createdAt: Date.now(),
        }),
        true,
      );
    },
    registerLive() {
      runner.registerDynamic(
        reminderTemplate.createSpec(def.id, {
          trigger: def.trigger,
          params: def.params,
          deliveryThreadId: def.deliveryThreadId,
        }),
        def.id,
      );
    },
    record(startedAt, triggerKind) {
      ledger.record({
        task_id: def.id,
        subject_key: 'thread-fixture-thread',
        outcome: 'RUN_DELIVERED',
        signal_summary: null,
        duration_ms: 0,
        started_at: iso(startedAt),
        assigned_cat_id: null,
        trigger_kind: triggerKind,
      });
    },
    async until(at) {
      t.mock.timers.tick(at - Date.now());
      await flush();
    },
  };
}

for (const [hours, legacyKind] of [
  [12, 'interval'],
  [24, null],
]) {
  test(`${hours}h reminder keeps one deadline across two pre-due restarts, despite a manual run`, async (t) => {
    const interval = hours * hour;
    const f = fixture(t, interval, epoch + hour);
    f.store.insert(f.def);
    // Old boots and old on-time intervals shared the same shape. Count the actual
    // attempt conservatively, without claiming it was a real planned slot.
    f.record(epoch, legacyKind);
    f.record(epoch + hour, 'manual');

    f.start();
    await f.until(epoch + 2 * hour);
    assert.equal(f.delivered.length, 0, 'first boot before the deadline must not deliver');
    f.start();
    await f.until(epoch + 2 * hour + 10);
    assert.equal(f.delivered.length, 0, 'second boot before the deadline must not deliver');
    await f.until(epoch + interval - 1);
    assert.equal(f.delivered.length, 0);
    await f.until(epoch + interval);
    assert.equal(f.delivered.length, 1);
    assert.equal(f.delivered[0].threadId, f.def.deliveryThreadId);
    assert.equal(f.delivered[0].targetCatId, f.def.params.targetCatId);
    assert.deepEqual(f.store.getById(f.def.id), f.def);
    const run = f.ledger.query(f.def.id, 1)[0];
    assert.equal(run.scheduled_at, iso(epoch + interval));
    assert.equal(run.fired_at, iso(epoch + interval));
    assert.equal(f.ledger.stats(f.def.id).delivered, 3);
  });
}

test('missed periods coalesce into one attempt and a failed attempt keeps the next interval', async (t) => {
  const interval = 12 * hour;
  const boot = epoch + 3 * interval + hour;
  const f = fixture(t, interval, boot);
  f.store.insert(f.def);
  f.record(epoch, 'interval');
  const deliver = f.sinks.deliver;
  f.sinks.deliver = async () => {
    throw new Error('fixture delivery failure');
  };
  f.start();
  await f.until(boot + 1);
  const [failure] = f.ledger.query(f.def.id, 1);
  assert.equal(failure.outcome, 'RUN_FAILED');
  assert.equal(failure.scheduled_at, iso(epoch + interval));
  assert.equal(failure.missed_slots, 2);
  assert.equal(f.ledger.stats(f.def.id).total, 2);
  assert.equal(f.delivered.length, 0);

  f.sinks.deliver = deliver;
  const next = Date.parse(failure.fired_at) + interval;
  f.start();
  await f.until(next - 1);
  assert.equal(f.delivered.length, 0);
  await f.until(next);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.ledger.query(f.def.id, 1)[0].outcome, 'RUN_DELIVERED');
});

test('live create and pause/resume defer the first tick for one period, including after restart', async (t) => {
  const interval = 12 * hour;
  const f = fixture(t, interval);
  f.def.createdAt = iso(epoch);
  const runner = f.start(false);
  f.store.insert(f.def);
  f.registerLive();
  await f.until(epoch + hour);
  assert.equal(f.delivered.length, 0);
  await runner.triggerNow(f.def.id, { manual: true });
  assert.equal(f.ledger.query(f.def.id, 1)[0].trigger_kind, 'manual');
  assert.equal(f.delivered.length, 1);

  f.start();
  await f.until(epoch + interval - 1);
  assert.equal(f.delivered.length, 1);
  await f.until(epoch + interval);
  assert.equal(f.delivered.length, 2);

  f.auditEnabled(false);
  f.unregister();
  await f.until(epoch + 3 * interval);
  assert.equal(f.delivered.length, 2);
  f.auditEnabled(true);
  f.registerLive();
  await f.until(epoch + 3 * interval + hour);
  assert.equal(f.delivered.length, 2);
  f.auditEnabled(true); // Repeated enable does not re-register or move the deadline.
  f.start();
  await f.until(epoch + 4 * interval - 1);
  assert.equal(f.delivered.length, 2);
  await f.until(epoch + 4 * interval);
  assert.equal(f.delivered.length, 3);
});

test('a delayed create approval starts the interval when the effect is applied', async (t) => {
  const interval = 12 * hour;
  const f = fixture(t, interval, epoch + interval);
  const appliedAt = Date.now();
  const proposalId = 'interval-create-proposal';
  f.mutations.create({
    proposalId,
    ownerUserId: 'fixture-user',
    requesterCatId: 'opus',
    mutation: { kind: 'create', task: f.def },
    status: 'pending',
    publication: { state: 'staged', stagedAt: Date.parse(f.def.createdAt) },
    createdAt: Date.parse(f.def.createdAt),
  });
  f.start(false);
  assert.ok(f.mutations.claimForApproval(proposalId, appliedAt));
  assert.equal(f.mutations.applyCreateEffect(proposalId, appliedAt).applied, true);
  f.registerLive();
  assert.ok(f.mutations.finalizeApproved(proposalId, 'fixture-user', appliedAt + 1));
  await f.until(appliedAt + 2);
  assert.equal(f.delivered.length, 0);

  f.start();
  await f.until(appliedAt + interval - 1);
  assert.equal(f.delivered.length, 0);
  await f.until(appliedAt + interval);
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(f.store.getById(f.def.id), f.def);
});

test('restarting after Queue admission but before the ledger write keeps one input and one receipt', async (t) => {
  const interval = 12 * hour;
  const f = fixture(t, interval, epoch - 1);
  const { id, deliveryThreadId: threadId, params } = f.def;
  f.store.insert(f.def);
  const messages = new MessageStore();
  const queue = new InvocationQueue();
  f.sinks.deliver = createDeliverFn({
    messageStore: messages,
    persistedQueueDelivery: new PersistedQueueDelivery({
      messages,
      queue,
      progress: async () => 'owned_deferred_busy',
    }),
    socketManager: { emitToUser() {}, broadcastToRoom() {} },
  });
  t.mock.method(
    f.ledger,
    'record',
    () => {
      throw new Error('fixture crash before ledger write');
    },
    { times: 1 },
  );
  const key = `scheduler-wake:${id}:interval:${iso(epoch)}`;
  const getQueue = () => queue.list(threadId, params.triggerUserId);

  const runner = f.start();
  await f.until(epoch);
  const original = messages.getByIdempotencyKey(params.triggerUserId, threadId, key);
  assert.ok(original);
  assert.equal(getQueue().length, 1);
  assert.equal(f.ledger.stats(id).total, 0);
  runner.stop();

  await f.until(epoch + hour);
  f.start();
  await f.until(epoch + hour + 1);
  assert.equal(getQueue().length, 1);
  assert.equal(getQueue()[0].payload.messageId, original.id);
  assert.deepEqual(getQueue()[0].targets, [params.targetCatId]);
  const [receipt] = f.ledger.query(id, 2);
  assert.equal(receipt.outcome, 'RUN_DELIVERED');
  assert.equal(receipt.scheduled_at, iso(epoch));
  assert.equal(f.ledger.stats(id).total, 1);
});
