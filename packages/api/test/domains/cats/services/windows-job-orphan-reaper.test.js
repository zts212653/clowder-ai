import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { InvocationTracker } = await import(
  '../../../../dist/domains/cats/services/agents/invocation/InvocationTracker.js'
);
const { InvocationOwnerReaper } = await import(
  '../../../../dist/domains/cats/services/agents/invocation/InvocationOwnerReaper.js'
);
const { recordWindowsJobExecutionLink } = await import('../../../../dist/utils/windows-job-execution-links.js');
const { createWindowsProviderHostScope } = await import('../../../../dist/utils/windows-provider-host.js');

function result(overrides = {}) {
  return {
    reconciled: 0,
    alreadyTerminal: 0,
    taskProgressCleared: 0,
    queueConverged: 0,
    errors: 0,
    durationMs: 0,
    ...overrides,
  };
}

async function reaperFixture({ liveTracker = false } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'orphan-reaper-'));
  const now = 1_000_000;
  const executionId = `exec-${randomUUID()}`;
  const invocationId = `inv-${randomUUID()}`;
  const child = {
    invocationId,
    parentInvocationId: executionId,
    threadId: 'thread-1',
    catId: 'codex-sol',
    userId: 'user-1',
    status: 'running',
    startedAt: now - 120_000,
    providerStartedAt: now - 120_000,
  };
  const record = {
    id: executionId,
    threadId: 'thread-1',
    userId: 'user-1',
    targetCats: ['codex-sol'],
    status: 'running',
    executionStartedAt: now - 120_000,
    createdAt: now - 120_000,
    updatedAt: now - 120_000,
  };
  recordWindowsJobExecutionLink({
    dataDir,
    jobName: `Local\\ClowderProviderJob-${randomUUID()}`,
    execution: { executionId, invocationId, threadId: 'thread-1', catId: 'codex-sol', userId: 'user-1' },
  });
  const tracker = new InvocationTracker({ maxSlotTtlMs: 1 });
  if (liveTracker) tracker.start('thread-1', 'codex-sol', 'user-1', ['codex-sol'], executionId);
  const terminated = [];
  const ownerActiveChecks = [];
  const teardowns = [];
  const reaper = new InvocationOwnerReaper({
    invocationTracker: tracker,
    invocationRecordStore: { get: async (id) => (id === executionId ? record : null) },
    listRunningRecords: async () => [record],
    turnExecutionStore: {
      listByParent: async () => [child],
      recordProviderTeardown: async (id, at) => {
        teardowns.push([id, at]);
        if (id === invocationId) child.providerTeardownAt = at;
      },
    },
    reconcileZombie: async () => result({ reconciled: 1 }),
    releaseExactOwner: async () => {},
    windowsJobDataDir: dataDir,
    windowsJobOrphanGraceMs: 1_000,
    ownerLeaseTtlMs: 100,
    now: () => now,
    terminateOrphanWindowsJobHost: async (id, _invocationIds, isOwnerActive) => {
      terminated.push(id);
      ownerActiveChecks.push(isOwnerActive);
      return { attempted: true, stopped: true, jobNames: ['job'], terminatedPids: [4242], remaining: [] };
    },
    log: { info() {}, warn() {} },
  });
  return {
    reaper,
    terminated,
    ownerActiveChecks,
    teardowns,
    child,
    cleanup: () => rm(dataDir, { recursive: true, force: true }),
  };
}

test('reaper force-terminates an orphan provider-host job only when no live owner remains', async (t) => {
  const fixture = await reaperFixture();
  t.after(fixture.cleanup);
  const sweep = await fixture.reaper.runOnce();
  assert.equal(fixture.terminated.length, 1, 'orphan job should be force-terminated');
  assert.equal(typeof fixture.ownerActiveChecks[0], 'function');
  assert.equal(await fixture.ownerActiveChecks[0](), false);
  assert.deepEqual(
    fixture.teardowns.map(([id]) => id),
    [fixture.child.invocationId],
  );
  assert.equal(fixture.child.providerTeardownAt !== undefined, true);
  assert.equal(sweep.deferredUnknown, 0);
});

test('reaper never force-terminates a provider-host job while its tracker owner is live', async (t) => {
  const fixture = await reaperFixture({ liveTracker: true });
  t.after(fixture.cleanup);
  const sweep = await fixture.reaper.runOnce();
  assert.equal(fixture.terminated.length, 0, 'live tracker must protect the provider host');
  assert.equal(fixture.ownerActiveChecks.length, 0);
  assert.equal(sweep.deferredUnknown, 1);
  assert.equal(fixture.child.providerTeardownAt, undefined);
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  'reaper terminates a real orphan provider-host job and records teardown',
  { skip: process.platform !== 'win32', timeout: 90_000 },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'orphan-reaper-real-'));
    const now = Date.now();
    const executionId = `exec-real-${randomUUID()}`;
    const invocationId = `inv-real-${randomUUID()}`;
    let scope;
    t.after(async () => {
      await scope?.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    });
    scope = await createWindowsProviderHostScope({
      dataDir,
      execution: { executionId, invocationId, threadId: 'thread-real', catId: 'codex-sol', userId: 'user-1' },
    });
    const host = await scope.take();
    const processHandle = host.launch({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      stdin: 'ignore',
    });
    const providerPid = processHandle.pid;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.equal(alive(providerPid), true);

    const child = {
      invocationId,
      parentInvocationId: executionId,
      threadId: 'thread-real',
      catId: 'codex-sol',
      userId: 'user-1',
      status: 'running',
      startedAt: now - 120_000,
      providerStartedAt: now - 120_000,
    };
    const record = {
      id: executionId,
      threadId: 'thread-real',
      userId: 'user-1',
      targetCats: ['codex-sol'],
      status: 'running',
      executionStartedAt: now - 120_000,
      createdAt: now - 120_000,
      updatedAt: now - 120_000,
    };
    const teardowns = [];
    const reaper = new InvocationOwnerReaper({
      invocationTracker: new InvocationTracker({ maxSlotTtlMs: 1 }),
      invocationRecordStore: { get: async (id) => (id === executionId ? record : null) },
      listRunningRecords: async () => [record],
      turnExecutionStore: {
        listByParent: async () => [child],
        recordProviderTeardown: async (id, at) => {
          teardowns.push(id);
          if (id === invocationId) child.providerTeardownAt = at;
        },
      },
      reconcileZombie: async () => result({ reconciled: 1 }),
      releaseExactOwner: async () => {},
      windowsJobDataDir: dataDir,
      windowsJobOrphanGraceMs: 1_000,
      ownerLeaseTtlMs: 100,
      now: () => now,
      log: { info() {}, warn() {} },
    });
    const sweep = await reaper.runOnce();
    assert.ok(teardowns.includes(invocationId), 'teardown recorded');
    assert.equal(sweep.deferredUnknown, 0);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(alive(providerPid), false, 'real provider tree should be terminated');
  },
);
