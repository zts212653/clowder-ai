import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { taskCliProviderIsStopped } from '../dist/domains/ball-custody/task-provider-stop-proof.js';
import { readUnixProcessSnapshotSync } from '../dist/utils/cli-process-ownership.js';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { taskNativeCallbackFixture } from './helpers/task-native-callback-fixture.js';

test('positive exact CLI manifest + OS teardown proves stop; empty, wrong and still-live owners do not', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Unix stop proof uses the host process table');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'task-native-owner-'));
  const previous = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = directory;
  const ref = {
    invocationId: 'exact-child',
    parentInvocationId: 'exact-parent',
    catId: 'codex',
    threadId: 'home',
    sourceMessageId: 'source',
  };
  let child;
  try {
    assert.equal(await taskCliProviderIsStopped(ref, 'task-user'), false, 'absence is not teardown');
    child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    await once(child, 'spawn');
    const observed = readUnixProcessSnapshotSync({ pids: [child.pid] }).get(child.pid);
    assert.ok(observed);
    const { pid, ppid, pgid, startedAt } = observed;
    const ownerId = '12345678-1234-4234-8234-123456789abc';
    const owners = join(directory, 'cli-process-owners');
    await mkdir(owners);
    await writeFile(
      join(owners, ownerId + '.json'),
      JSON.stringify({
        v: 1,
        ownerId,
        createdAt: Date.now(),
        supervisor: { pid, ppid, pgid, startedAt },
        root: { pid, ppid, pgid, startedAt },
        execution: {
          executionId: ref.parentInvocationId,
          invocationId: ref.invocationId,
          catId: ref.catId,
          threadId: ref.threadId,
          userId: 'task-user',
        },
      }),
    );
    assert.equal(await taskCliProviderIsStopped(ref, 'task-user'), false, 'the actual child is still alive');
    assert.equal(await taskCliProviderIsStopped({ ...ref, invocationId: 'other-child' }, 'task-user'), false);
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    assert.equal(await taskCliProviderIsStopped(ref, 'task-user'), true, 'the exact recorded process is now gone');
    await writeFile(join(owners, 'invalid.json'), '{invalid');
    assert.equal(await taskCliProviderIsStopped(ref, 'task-user'), false, 'corrupt discovery is unknown');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  'the automatic Task handoff consumes only exact Windows Job exit proof',
  { skip: process.platform !== 'win32', timeout: 120_000 },
  async (t) => {
    const f = await taskNativeCallbackFixture(t);
    const userId = 'native-user';
    const old = {
      invocationId: 'exact-child',
      parentInvocationId: 'exact-parent',
      catId: 'codex',
      threadId: f.home.id,
      userId,
    };
    const bindSource = await f.messages.append({
      from: { kind: 'agent', catId: 'codex' },
      userId,
      threadId: old.threadId,
      content: 'Original Task execution',
      mentions: ['codex'],
      origin: 'callback',
      timestamp: 1,
      extra: {
        taskHandoff: await f.handoffs.prepare({
          taskId: f.task.id,
          expectedOwnerRevision: 0,
          actor: old,
          targetCatId: 'codex',
          targetThreadId: old.threadId,
        }),
      },
    });
    f.turns.createRunning({ ...old, startedAt: 1, executionKind: 'ordinary', providerLifecycleTracked: true });
    await f.handoffs.start(bindSource.id, old, old.parentInvocationId);
    assert.equal(f.turns.markProviderStarted(old.invocationId, 2), true);
    f.turns.interruptRunningBefore(10, { endedAt: 10, terminalReason: 'process_restart' });
    const originalTurn = f.turns.get(old.invocationId);
    const originalTask = f.tasks.get(f.task.id);
    const ref = originalTask.executionRef;
    f.handoffs.deps.providerIsStopped = taskCliProviderIsStopped;

    const starts = [];
    const started = Promise.withResolvers();
    const processor = new QueueProcessor({
      queue: f.queue,
      messageStore: f.messages,
      turnExecutionStore: f.turns,
      taskStore: f.tasks,
      ordinaryTaskHandoffs: f.handoffs,
      invocationRecordStore: f.invocationRecords,
      invocationTracker: new InvocationTracker(),
      router: {
        async resolveExplicitTargets(targets) {
          return [...targets];
        },
        async resolveConversationTargetsAtAdmission(targets) {
          return [...targets];
        },
        async ackCollectedCursors() {},
        async *routeExecution(_owner, _prompt, threadId, sourceId, [catId], _intent, options) {
          const successor = {
            invocationId: 'new-child',
            parentInvocationId: options.parentInvocationId,
            userId,
            threadId,
            catId,
            startedAt: Date.now(),
          };
          f.turns.createRunning({ ...successor, executionKind: 'ordinary', providerLifecycleTracked: true });
          assert.equal(await f.handoffs.start(sourceId, successor, successor.parentInvocationId), f.task.id);
          await options.onLifecycleInvocationStarted(successor);
          starts.push({ sourceId, catId });
          started.resolve();
          yield { type: 'done', catId, isFinal: true, timestamp: Date.now() };
        },
      },
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      log: { info() {}, warn() {}, error() {} },
    });

    const dataDir = await mkdtemp(join(tmpdir(), 'task-native-job-'));
    const previous = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_DATA_DIR = dataDir;
    const jobOwner = new URL('../dist/utils/windows-job-owner.js', import.meta.url);
    const jobLinks = new URL('../dist/utils/windows-job-execution-links.js', import.meta.url);
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { adoptWindowsApiJob } from ${JSON.stringify(jobOwner.href)};
    import { recordWindowsJobExecutionLink } from ${JSON.stringify(jobLinks.href)};
    const [dataDir, execution] = process.argv.slice(1);
    const adoption = await adoptWindowsApiJob({ dataDir });
    if (adoption.adopted)
      recordWindowsJobExecutionLink({ dataDir, jobName: adoption.job.record.jobName, execution: JSON.parse(execution) });
    process.on('message', () => process.disconnect());
    process.send(adoption);
  `,
        dataDir,
        JSON.stringify({ ...ref, userId, executionId: ref.parentInvocationId }),
      ],
      {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        windowsHide: true,
      },
    );
    const exited = once(child, 'exit');
    try {
      const adoption = await Promise.race([
        once(child, 'message').then(([message]) => message),
        exited.then(([code]) => {
          throw new Error(`Job owner exited before readiness: ${code}`);
        }),
      ]);
      assert.equal(adoption.adopted, true, JSON.stringify(adoption));
      const posted = await f.send({ targetCats: ['opus'] });
      assert.equal(posted.statusCode, 200, posted.body);
      const sourceId = posted.json().messageId;
      assert.equal((await f.handoffs.apply(sourceId)).kind, 'waiting');
      await processor.requestDrain(old.threadId);
      assert.deepEqual(starts, []);
      assert.deepEqual(f.tasks.get(f.task.id), originalTask);
      assert.deepEqual(f.turns.get(old.invocationId), originalTurn);
      child.send('exit');
      assert.deepEqual(await exited, [0, null]);
      assert.equal(await taskCliProviderIsStopped(ref, userId), true, 'the exact Job closed');
      assert.equal(await taskCliProviderIsStopped({ ...ref, parentInvocationId: 'other-parent' }, userId), false);
      assert.equal(await taskCliProviderIsStopped({ ...ref, invocationId: 'unlinked' }, userId), false);
      assert.equal(await taskCliProviderIsStopped(ref, 'another-tenant'), false);
      await processor.requestDrain(old.threadId);
      await Promise.race([
        started.promise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Successor did not start after exact teardown')), 5_000).unref(),
        ),
      ]);
      assert.deepEqual(starts, [{ sourceId, catId: 'opus' }]);
      assert.equal((await f.handoffs.apply(sourceId)).kind, 'replayed');
      await f.queue.hydrateFromLedger(f.messages);
      await processor.requestDrain(old.threadId);
      assert.deepEqual(starts, [{ sourceId, catId: 'opus' }]);

      const ended = f.turns.get(old.invocationId);
      assert.deepEqual(ended, { ...originalTurn, providerTeardownAt: ended.providerTeardownAt });
      assert.equal(typeof ended.providerTeardownAt, 'number');
      assert.equal((await f.messages.getById(bindSource.id)).content, bindSource.content);
      const finalTask = f.tasks.get(f.task.id);
      assert.equal(finalTask.ownerCatId, 'opus');
      assert.equal(finalTask.executionRef.invocationId, 'new-child');
      assert.equal(finalTask.executionRef.sourceMessageId, sourceId);
      assert.equal(finalTask.ownerRevision, 1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previous;
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
