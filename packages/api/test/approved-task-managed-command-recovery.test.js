import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { readDurableGateRecord } from '../dist/domains/managed-job/durable-managed-gate-job-store.js';
import { ManagedJobService } from '../dist/domains/managed-job/ManagedJobService.js';
import { readManagedJobRecovery } from '../dist/domains/managed-job/managed-job-recovery-ledger.js';
import { readUnixProcessSnapshot, sameUnixProcess } from '../dist/utils/cli-process-ownership.js';
import {
  approvedTaskFixture,
  approvedTaskProviderEvents,
  OWNER,
  runApprovedTaskProvider as runProvider,
  TARGET,
  USER,
} from './helpers/approved-task-contract-fixture.js';
import {
  completedWake,
  controlledCommand,
  hold,
  post,
  publish,
} from './helpers/approved-task-managed-command-fixture.js';
import { isolateManagedJobData } from './helpers/isolated-managed-job-data.js';
import { redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

isolateManagedJobData();
const REVIEWER = 'opus';

async function fixture(t, memory) {
  const f = await approvedTaskFixture(t, { memory, legacy: false, autoStart: true, managedCommands: true });
  const [entry] = await f.queue.listAllDurable(f.childId);
  f.seed = await f.messages.getById(entry.payload.messageId);
  assert.ok(await f.queue.terminalizeEntryDurable(f.childId, USER, entry.id));
  return f;
}

function done(f, headers, resultMessageId) {
  return post(f, 'update-task', headers, {
    taskId: f.task.id,
    status: 'done',
    expectedOwnerRevision: 0,
    resultMessageId,
  });
}

async function waitFor(read, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(25);
  }
  assert.fail(label);
}

function queueReceiver(f, received, notifications) {
  const router = {
    async resolveExplicitTargets(targets) {
      return targets;
    },
    async resolveConversationTargetsAtAdmission(targets) {
      return targets;
    },
    async ackCollectedCursors() {},
    async *routeExecution(userId, prompt, threadId, sourceId, targets, _intent, options) {
      assert.equal(userId, USER);
      assert.equal(threadId, f.childId);
      assert.deepEqual(targets, [TARGET]);
      const source = await f.messages.getById(sourceId);
      yield* approvedTaskProviderEvents(
        f,
        TARGET,
        source,
        async (_headers, invocationId, providerPrompt) => {
          received.push({ invocationId, sourceId, prompt: providerPrompt, task: await f.tasks.get(f.task.id) });
        },
        {
          parentInvocationId: options.parentInvocationId,
          onLifecycleInvocationStarted: options.onLifecycleInvocationStarted,
          signal: options.signalForCat?.(TARGET) ?? options.signal,
          prompt,
        },
      );
    },
  };
  return new QueueProcessor({
    queue: f.queue,
    invocationTracker: new InvocationTracker(),
    invocationRecordStore: f.records,
    router,
    messageStore: f.messages,
    turnExecutionStore: f.turns,
    taskStore: f.tasks,
    ordinaryTaskHandoffs: f.handoffs,
    socketManager: {
      broadcastAgentMessage() {},
      broadcastToRoom() {},
      emitToUser(_user, event, data) {
        notifications.push({ event, data });
      },
    },
    log: { info() {}, warn() {}, error() {} },
  });
}

async function observeGenuineWake(f, wake) {
  const received = [];
  const notifications = [];
  const before = await f.tasks.get(f.task.id);
  const receiver = queueReceiver(f, received, notifications);
  assert.equal((await receiver.processNext(f.childId, USER)).started, true);
  const turn = await waitFor(async () => {
    const record = received[0] && (await f.turns.get(received[0].invocationId));
    return record?.providerTeardownAt && record.status !== 'running' ? record : null;
  }, 'the command notification must reach and finish the provider');
  assert.equal(turn.status, 'succeeded');
  await waitFor(
    async () => (await f.queue.listAllDurable(f.childId)).length === 0,
    'the delivered Queue entry must retire',
  );
  await f.holdBallDeps.managedCommandWakeRecovery.runOnce();
  assert.equal((await receiver.processNext(f.childId, USER)).started, false);
  assert.equal(received.length, 1);
  assert.equal(received[0].sourceId, wake.id);
  assert.ok(received[0].prompt.includes(wake.content));
  assert.deepEqual(received[0].task, before);
  assert.deepEqual(await f.tasks.get(f.task.id), before);
  const persisted = await f.messages.getById(wake.id);
  assert.equal(persisted.content, wake.content);
  assert.notEqual(persisted.deliveryStatus, 'canceled');
  assert.equal(
    notifications.some(({ event, data }) => event === 'message_deleted' && data.messageId === wake.id),
    false,
  );
}

async function lostWake(f, registration, releaseCommand) {
  const recovery = f.holdBallDeps.managedCommandWakeRecovery;
  recovery.recordLost = async () => 'pending'; // The watcher in the stopped API process cannot report.
  const job = new ManagedJobService().resolve(registration.wakeWhen.jobId);
  const identity = await waitFor(() => {
    const record = readDurableGateRecord(job);
    return record?.state === 'running' && record.attemptToken && record.ownerIdentity;
  }, 'the isolated job must have an admitted worker');
  const snapshot = await readUnixProcessSnapshot({ pids: [identity.pid] });
  assert.notEqual(identity.pid, process.pid);
  assert.ok(
    sameUnixProcess(identity, snapshot?.get(identity.pid)),
    'verify the exact owned job worker before stopping it',
  );
  process.kill(identity.pid, 'SIGKILL');
  await releaseCommand();
  const terminal = await waitFor(async () => {
    await recovery.runOnce();
    const record = readDurableGateRecord(job);
    return record?.terminalStatus === 'lost' ? record : null;
  }, 'the recovery sweep must durably classify the interrupted job as lost');
  const wake = await completedWake(f, registration);
  assert.ok(terminal.result?.tailOutput);
  assert.ok(wake.content.includes(terminal.result.tailOutput));
  return wake;
}

for (const memory of [true, false]) {
  const backend = memory ? 'in-memory' : 'isolated Redis';
  const options = memory ? {} : { skip: redisIsolationSkipReason(process.env.REDIS_URL) };
  for (const scenario of ['done', 'owner ABA', 'lost']) {
    test(
      `${backend}: a canonical ${scenario} wake still delivers its output without Task binding`,
      options,
      async (t) => {
        const f = await fixture(t, memory);
        const controlled = await controlledCommand(t);
        let registration;
        try {
          await runProvider(f, TARGET, f.seed, async (headers) => {
            registration = await hold(f, headers, controlled.command);
            if (scenario === 'done') {
              const result = await publish(f, headers, { content: 'Saved before the command finished.' });
              const response = await done(f, headers, result.id);
              assert.equal(response.statusCode, 200, response.body);
            }
          });
          if (scenario === 'owner ABA') {
            await f.tasks.update(f.task.id, { ownerCatId: REVIEWER });
            await f.tasks.update(f.task.id, { ownerCatId: OWNER });
            assert.equal((await f.tasks.get(f.task.id)).ownerRevision, 2);
          }
          if (scenario !== 'lost') await controlled.release();
          const wake =
            scenario === 'lost'
              ? await lostWake(f, registration, controlled.release)
              : await completedWake(f, registration);
          assert.equal(wake.source.meta.ordinaryTaskContinuation, true);
          if (scenario !== 'lost') assert.match(wake.content, /real managed command completed/);
          await observeGenuineWake(f, wake);
        } finally {
          // Limit cleanup to the fixture's private command marker.
          await controlled.release();
        }
      },
    );
  }

  test(`${backend}: a replaced hold cannot wake the provider when its old command completes`, options, async (t) => {
    const f = await fixture(t, memory);
    const obsolete = await controlledCommand(t);
    const current = await controlledCommand(t);
    const received = [];
    const receiver = queueReceiver(f, received, []);
    let first;
    let second;
    try {
      await runProvider(f, TARGET, f.seed, async (headers) => {
        first = await hold(f, headers, obsolete.command);
        second = await hold(f, headers, current.command);
      });
      assert.notEqual(first.taskId, second.taskId);
      const retired = f.holdBallDeps.dynamicTaskStore.getById(first.taskId);
      assert.equal(retired.params.holdLifecycle.status, 'retired_by_replacement');
      assert.equal(retired.params.holdLifecycle.replacedByTaskId, second.taskId);
      await obsolete.release();
      const job = new ManagedJobService().resolve(first.wakeWhen.jobId);
      const receipt = await waitFor(async () => {
        await f.holdBallDeps.managedCommandWakeRecovery.runOnce();
        const intent = readManagedJobRecovery(job)?.recovery.wakeIntent;
        if (intent?.status === 'not_applicable') return { retiredIntent: intent };
        // The original watcher can persist read-only terminal visibility before the sweep retires the wake.
        const hold = f.holdBallDeps.dynamicTaskStore.getById(first.taskId);
        const messageId = hold.params.holdLifecycle.managedCommand?.messageId;
        return messageId ? { message: await f.messages.getById(messageId) } : null;
      }, 'the completed old job must retain its retirement');
      if (receipt.retiredIntent) {
        assert.match(receipt.retiredIntent.ownerWaitRef, /retired_by_replacement$/);
      } else {
        assert.equal(receipt.message.from.service, 'managed-command-terminal-recovery');
        assert.equal(receipt.message.source.meta.jobId, first.wakeWhen.jobId);
        assert.deepEqual(receipt.message.mentions, []);
        assert.equal(receipt.message.source.meta.ordinaryTaskContinuation, undefined);
      }
      assert.equal(readDurableGateRecord(job).terminalStatus, 'green');
      assert.equal((await receiver.processNext(f.childId, USER)).started, false);
      assert.deepEqual(received, []);
      const messages = await f.messages.getByThread(f.childId, 40, USER, { includeQueuedUserMessages: true });
      assert.ok(!messages.some((message) => message.from?.service === 'managed-command-wake'));
      assert.equal((await f.queue.listAllDurable(f.childId)).length, 0);
    } finally {
      await obsolete.release();
      await current.release();
      if (second) await completedWake(f, second);
    }
  });

  test(
    `${backend}: a later authenticated turn can deliver the already committed managed result once`,
    options,
    async (t) => {
      const f = await fixture(t, memory);
      let registration;
      await runProvider(f, TARGET, f.seed, async (headers) => {
        registration = await hold(f, headers, 'printf delivery-retry');
      });
      const wake = await completedWake(f, registration);
      let result;
      const count = f.queue.countAgentEntriesForThread.bind(f.queue);
      await runProvider(f, TARGET, wake, async (headers) => {
        result = await publish(f, headers, { content: 'Recovered final report.' });
        f.queue.countAgentEntriesForThread = (threadId) => (threadId === f.source.id ? 10 : count(threadId));
        try {
          const blocked = await done(f, headers, result.id);
          assert.equal(blocked.json().error, 'task_result_dispatch_deferred');
        } finally {
          f.queue.countAgentEntriesForThread = count;
        }
      });
      assert.equal((await f.tasks.get(f.task.id)).ordinaryFinalReport.messageId, result.id);
      assert.equal((await f.queue.listAllDurable(f.source.id)).length, 0);
      const nudge = await f.messages.append({
        threadId: f.childId,
        userId: USER,
        from: { kind: 'user', userId: USER },
        content: 'Deliver the saved result.',
        mentions: [TARGET],
        timestamp: Date.now(),
      });
      await runProvider(f, TARGET, nudge, async (headers) => {
        assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
        const delivered = await done(f, headers, result.id);
        assert.equal(delivered.statusCode, 200, delivered.body);
        const report = delivered.json().terminalReport;
        assert.equal(report.replayed, false);
        const retry = await done(f, headers, result.id);
        assert.equal(retry.statusCode, 200, retry.body);
        assert.deepEqual(retry.json().terminalReport, { ...report, replayed: true });
        const other = await publish(f, headers, { content: 'An unrelated result.' });
        assert.equal((await done(f, headers, other.id)).statusCode, 409);
      });
      assert.equal((await f.queue.listAllDurable(f.source.id)).length, 1);
    },
  );
}
