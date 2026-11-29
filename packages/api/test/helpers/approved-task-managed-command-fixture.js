import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { SqliteHoldQuotaStore } from '../../dist/domains/ball-custody/hold-quota-store.js';
import { ManagedCommandWakeRecoverySweep } from '../../dist/domains/ball-custody/ManagedCommandWakeRecoverySweep.js';
import { createManagedCommandWakeAdmission } from '../../dist/domains/ball-custody/managed-command-wake-admission.js';
import { createManagedCommandWakeCarrierAdapter } from '../../dist/domains/ball-custody/managed-command-wake-carrier-adapter.js';
import { applyMigrations } from '../../dist/domains/memory/schema.js';
import { DynamicTaskStore } from '../../dist/infrastructure/scheduler/DynamicTaskStore.js';

export function approvedTaskManagedCommandFixture(
  t,
  { registry, messages, threads, queue, records, handoffs, userId, sockets },
) {
  const db = new Database(':memory:');
  applyMigrations(db);
  const dynamicTaskStore = new DynamicTaskStore(db);
  const holdQuotaStore = new SqliteHoldQuotaStore({ dbPath: ':memory:' });
  t.after(async () => {
    await holdQuotaStore.close();
    db.close();
  });
  const taskRunner = {
    registerDynamic() {},
    unregister() {
      return true;
    },
  };
  const admitWake = createManagedCommandWakeAdmission({ queue, messageStore: messages, async notifyAdmitted() {} });
  const managedCommandWakeRecovery = new ManagedCommandWakeRecoverySweep({
    dynamicTaskStore,
    messageStore: messages,
    socketManager: sockets,
    taskRunner,
    invocationRecordStore: records,
    admitWake,
    ...createManagedCommandWakeCarrierAdapter({
      messageStore: messages,
      invocationRecordStore: records,
      invocationQueue: queue,
    }),
  });
  return {
    registry,
    ownerUserId: userId,
    taskRunner,
    templateRegistry: { get: () => ({ createSpec: (taskId) => ({ taskId }) }) },
    dynamicTaskStore,
    messageStore: messages,
    socketManager: sockets,
    threadStore: threads,
    invocationRecordStore: records,
    ordinaryTaskHandoffs: handoffs,
    holdQuotaStore,
    admitManagedWake: admitWake,
    managedCommandWakeRecovery,
  };
}

export const post = (f, endpoint, headers, payload) =>
  f.app.inject({ method: 'POST', url: `/api/callbacks/${endpoint}`, headers, payload });

export async function hold(f, headers, command) {
  const result = await post(f, 'hold-ball', headers, {
    reason: 'Test a managed command in this approved work turn',
    nextStep: 'Read the real completion',
    wakeWhen: { command, executionSlaMs: 20000 },
  });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().held, true, result.body);
  assert.ok(result.json().wakeWhen.jobId);
  return result.json();
}

export async function completedWake(f, hold) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const messages = await f.messages.getByThread(f.childId, 30, f.task.userId, { includeQueuedUserMessages: true });
    const wake = messages.find(
      (message) =>
        message.source?.meta?.jobId === hold.wakeWhen.jobId &&
        message.from?.kind === 'system' &&
        message.from.service === 'managed-command-wake',
    );
    if (wake) return wake;
    await delay(20);
  }
  assert.fail('the managed command producer did not persist its real wake');
}

export async function publish(f, headers, payload) {
  const response = await post(f, 'post-message', headers, payload);
  assert.equal(response.statusCode, 200, response.body);
  return f.messages.getById(response.json().messageId);
}

export async function controlledCommand(t) {
  const dir = await mkdtemp(join(tmpdir(), 'task-managed-command-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, 'await.mjs');
  const ready = join(dir, 'ready');
  await writeFile(
    file,
    [
      "import { existsSync } from 'node:fs';",
      "import { setTimeout } from 'node:timers/promises';",
      'for (let i = 0; i < 3000 && !existsSync(process.argv[2]); i++) await setTimeout(5);',
      'if (!existsSync(process.argv[2])) process.exitCode = 1;',
      "else process.stdout.write('real managed command completed');",
    ].join('\n'),
  );
  return { command: `node "${file}" "${ready}"`, release: () => writeFile(ready, '') };
}

export function copyWake(f, wake, meta = {}) {
  return f.messages.append({
    threadId: f.childId,
    userId: f.task.userId,
    from: { kind: 'system', service: 'managed-command-wake' },
    content: 'Managed completion transport probe',
    mentions: [],
    timestamp: Date.now(),
    source: { ...wake.source, meta: { ...wake.source.meta, ...meta } },
  });
}
