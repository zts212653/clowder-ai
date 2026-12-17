import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { taskCliProviderIsStopped } from '../dist/domains/ball-custody/task-provider-stop-proof.js';
import { queryWindowsControllers, windowsControllerKey } from '../dist/utils/windows-job-queries.js';
import {
  DECLARED_ISOLATION,
  mountRecoveryApp,
  seedInterruptedHandoff,
} from './helpers/task-manual-recovery-fixture.js';

test(
  'an owner recovers from the original Windows Job after its provider exit message was lost',
  {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  },
  async (t) => {
    const { f, userId, threadId, task, executionRef, oldExecution } = await seedInterruptedHandoff(t, {
      exitConfirmed: false,
    });
    const { starts, post, processor } = await mountRecoveryApp(t, f, task.id);
    const dataDir = await mkdtemp(join(tmpdir(), 'task-supervised-recovery-'));
    const previousDir = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_DATA_DIR = dataDir;
    t.after(async () => {
      if (previousDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousDir;
      await rm(dataDir, { recursive: true, force: true });
    });
    f.handoffs.deps.providerIsStopped = taskCliProviderIsStopped;
    const providerHostUrl = new URL('../dist/utils/windows-provider-host.js', import.meta.url).href;
    const controller = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { once } from 'node:events';
    import { createWindowsProviderHostScope } from ${JSON.stringify(providerHostUrl)};
    const [dataDir, ref] = process.argv.slice(1);
    const scope = await createWindowsProviderHostScope({ dataDir, execution: JSON.parse(ref) });
    const host = await scope.take();
    const child = host.launch({ command: process.execPath, args: ['-e', ''], env: { ...process.env } });
    await once(child, 'exit');
    if (!(await scope.close())) throw new Error('provider Job did not close');
    // The provider finished. This controller never sent its callback or cleared its durable Job evidence.
    process.once('message', () => process.disconnect());
    process.send({ ...host.job.controller, sessionId: host.job.sessionId });
  `,
        dataDir,
        JSON.stringify({ ...executionRef, executionId: executionRef.parentInvocationId, userId }),
      ],
      {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        windowsHide: true,
      },
    );
    const exited = once(controller, 'exit');
    t.after(async () => {
      if (controller.exitCode === null && controller.signalCode === null) controller.kill();
      await exited;
    });
    const live = await Promise.race([
      once(controller, 'message').then(([descriptor]) => descriptor),
      exited.then(([code]) => {
        throw new Error(`test controller exited before readiness: ${code}`);
      }),
    ]);
    // Exercise the kernel reader for two births at the same PID. The hypothetical earlier
    // birth exists only in this query and never changes the supervisor's real owner record.
    const earlierBirth = { ...live, createdAt: '2000-01-01T00:00:00.0000000Z' };
    const identities = await queryWindowsControllers([live, earlierBirth]);
    assert.equal(identities.get(windowsControllerKey(live)), 'alive');
    assert.equal(identities.get(windowsControllerKey(earlierBirth)), 'gone');

    const payload = {
      expectedOwnerRevision: 0,
      executionRef,
      targetCatId: 'opus',
      clientMessageId: 'natural-job-exit',
      reason: 'Continue the same task after the supervised provider ended',
      isolation: DECLARED_ISOLATION,
    };
    const held = await post(payload);
    assert.equal(held.statusCode, 409, held.body);
    assert.equal(held.json().code, 'RECOVERY_CARRIER_UNSUPPORTED');
    assert.deepEqual(f.turns.get(executionRef.invocationId), oldExecution);
    assert.deepEqual(starts, []);

    controller.send('exit');
    assert.deepEqual(await exited, [0, null]);
    const accepted = await post(payload);
    assert.equal(accepted.statusCode, 200, accepted.body);
    const { sourceMessageId } = accepted.json();
    await processor.requestDrain(threadId);
    assert.equal(f.tasks.get(task.id).executionRef.sourceMessageId, sourceMessageId);
    assert.deepEqual(starts, [{ sourceId: sourceMessageId, catId: 'opus', threadId }]);
    const observed = f.turns.get(executionRef.invocationId);
    assert.equal(observed.status, oldExecution.status);
    assert.equal(observed.endedAt, oldExecution.endedAt);
    assert.equal(observed.terminalReason, oldExecution.terminalReason);
    assert.ok(observed.providerTeardownAt > oldExecution.endedAt);
    const replay = await post(payload);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().queue, 'replayed');
    assert.equal(replay.json().sourceMessageId, sourceMessageId);
    assert.equal(starts.length, 1);
  },
);
