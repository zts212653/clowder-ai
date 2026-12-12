import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';

describe('TaskRunnerV2', () => {
  let db, runner, ledger;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    runner = new TaskRunnerV2({ logger: silentLogger, ledger });
  });

  afterEach(() => {
    if (runner) runner.stop();
  });

  it('owns recovery cadence through stop and rejects a duplicate loop without starting another writer', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let calls = 0;
    const observations = [];
    runner.registerRecoveryLoop({
      id: 'test-recovery',
      intervalMs: 30_000,
      runOnce: async () => {
        calls++;
        return { processed: 1 };
      },
      observe: (result) => observations.push(result),
    });
    assert.throws(
      () =>
        runner.registerRecoveryLoop({
          id: 'test-recovery',
          intervalMs: 30_000,
          runOnce: async () => {
            calls++;
            return {};
          },
          observe() {},
        }),
      /already registered/,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(observations.length, 2);
    runner.stop();
    t.mock.timers.tick(90_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2, 'stopped owner cannot continue polling');
  });

  it('registers and lists tasks', () => {
    runner.register({
      id: 'test-task',
      profile: 'awareness',
      trigger: { type: 'interval', ms: 60000 },
      admission: { gate: async () => ({ run: false, reason: 'test' }) },
      run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    assert.deepEqual(runner.getRegisteredTasks(), ['test-task']);
  });

  it('rejects duplicate task ids', () => {
    const task = {
      id: 'dup',
      profile: 'poller',
      trigger: { type: 'interval', ms: 1000 },
      admission: { gate: async () => ({ run: false, reason: 'no' }) },
      run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    };
    runner.register(task);
    assert.throws(() => runner.register(task), /duplicate/i);
  });

  it('gate run:false → SKIP_NO_SIGNAL in ledger (whenNoSignal = record)', async () => {
    runner.register({
      id: 'skip-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: { gate: async () => ({ run: false, reason: 'nothing new' }) },
      run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'record' },
      enabled: () => true,
    });
    await runner.triggerNow('skip-test');
    const rows = ledger.query('skip-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'SKIP_NO_SIGNAL');
  });

  it('gate run:false + whenNoSignal=drop → no ledger entry', async () => {
    runner.register({
      id: 'drop-test',
      profile: 'awareness',
      trigger: { type: 'interval', ms: 999999 },
      admission: { gate: async () => ({ run: false, reason: 'quiet' }) },
      run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    await runner.triggerNow('drop-test');
    const rows = ledger.query('drop-test', 10);
    assert.equal(rows.length, 0);
  });

  it('gate run:true with workItems → execute per item → RUN_DELIVERED per subject', async () => {
    const calls = [];
    runner.register({
      id: 'run-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [
            { signal: { count: 3 }, subjectKey: 'pr-42' },
            { signal: { count: 1 }, subjectKey: 'pr-99' },
          ],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (signal, key) => {
          calls.push({ signal, key });
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    await runner.triggerNow('run-test');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].signal, { count: 3 });
    assert.equal(calls[0].key, 'pr-42');
    assert.equal(calls[1].key, 'pr-99');
    const rows = ledger.query('run-test', 10);
    assert.equal(rows.length, 2);
    const subjects = rows.map((r) => r.subject_key).sort();
    assert.deepEqual(subjects, ['pr-42', 'pr-99']);
    assert.ok(rows.every((r) => r.outcome === 'RUN_DELIVERED'));
  });

  it('execute throws for one workItem → RUN_FAILED for that subject only', async () => {
    runner.register({
      id: 'partial-fail',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [
            { signal: 'ok', subjectKey: 'a' },
            { signal: 'boom', subjectKey: 'b' },
          ],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (signal) => {
          if (signal === 'boom') throw new Error('boom');
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    await runner.triggerNow('partial-fail');
    const rows = ledger.query('partial-fail', 10);
    assert.equal(rows.length, 2);
    const bySubject = Object.fromEntries(rows.map((r) => [r.subject_key, r.outcome]));
    assert.equal(bySubject['a'], 'RUN_DELIVERED');
    assert.equal(bySubject['b'], 'RUN_FAILED');
  });

  it('disabled task → no execute, no ledger', async () => {
    let ran = false;
    runner.register({
      id: 'disabled-test',
      profile: 'awareness',
      trigger: { type: 'interval', ms: 999999 },
      admission: { gate: async () => ({ run: true, workItems: [{ signal: 'x', subjectKey: 'y' }] }) },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          ran = true;
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'record' },
      enabled: () => false,
    });
    await runner.triggerNow('disabled-test');
    assert.ok(!ran);
  });

  it('overlap guard — concurrent tick skipped + SKIP_OVERLAP in ledger', async () => {
    let callCount = 0;
    runner.register({
      id: 'overlap-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          callCount++;
          await new Promise((r) => setTimeout(r, 100));
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    const p1 = runner.triggerNow('overlap-test');
    const p2 = runner.triggerNow('overlap-test');
    await Promise.all([p1, p2]);
    assert.equal(callCount, 1, 'second trigger should be skipped');
    const rows = ledger.query('overlap-test', 10);
    const skipRows = rows.filter((r) => r.outcome === 'SKIP_OVERLAP');
    assert.equal(skipRows.length, 1);
  });

  it('triggerNow throws for unknown task', async () => {
    await assert.rejects(() => runner.triggerNow('nope'), /unknown/i);
  });

  it('gate throw does not produce unhandled rejection on interval tick', async () => {
    const errors = [];
    const handler = (err) => errors.push(err);
    process.on('unhandledRejection', handler);
    try {
      runner.register({
        id: 'gate-boom',
        profile: 'poller',
        trigger: { type: 'interval', ms: 50 },
        admission: {
          gate: async () => {
            throw new Error('gate boom');
          },
        },
        run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
        state: { runLedger: 'sqlite' },
        outcome: { whenNoSignal: 'drop' },
        enabled: () => true,
      });
      runner.start();
      // Wait for at least one tick to fire
      await new Promise((r) => setTimeout(r, 150));
      runner.stop();
      // Allow microtask queue to flush
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(errors.length, 0, 'should have no unhandled rejections');
    } finally {
      process.removeListener('unhandledRejection', handler);
    }
  });

  it('execute exceeding timeoutMs is aborted with RUN_FAILED', async () => {
    let started = false;
    runner.register({
      id: 'timeout-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'slow', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 30,
        execute: async () => {
          started = true;
          await new Promise((r) => setTimeout(r, 200));
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    await runner.triggerNow('timeout-test');
    assert.ok(started, 'execute should have started');
    const rows = ledger.query('timeout-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'RUN_FAILED');
  });

  it('timeout aborts execute and holds overlap until cancellation cleanup settles', async () => {
    let executionCount = 0;
    let postTimeoutExternalIo = 0;
    let abortObserved = false;
    let releaseCancellationCleanup;
    const cancellationCleanup = new Promise((resolve) => {
      releaseCancellationCleanup = resolve;
    });
    runner.register({
      id: 'reentry-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 30,
        execute: async (_signal, _subjectKey, ctx) => {
          executionCount++;
          if (!ctx.signal) {
            await new Promise((r) => setTimeout(r, 80));
            postTimeoutExternalIo++;
            return;
          }
          await new Promise((resolve) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                abortObserved = true;
                void cancellationCleanup.then(resolve);
              },
              { once: true },
            );
          });
          ctx.signal.throwIfAborted();
          postTimeoutExternalIo++;
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    // Timeout should abort the underlying execute, but the task-level overlap
    // lock and terminal ledger must wait for its cancellation cleanup.
    const p1 = runner.triggerNow('reentry-test');
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(abortObserved, true, 'execute should observe the timeout abort');
    assert.equal(ledger.query('reentry-test', 10).length, 0, 'timeout must not become terminal before cleanup');

    const p2 = runner.triggerNow('reentry-test');
    await p2;
    releaseCancellationCleanup();
    await p1;

    assert.equal(postTimeoutExternalIo, 0, 'aborted execute must not perform external I/O after timeout');
    const rows = ledger.query('reentry-test', 10);
    const skipRows = rows.filter((r) => r.outcome === 'SKIP_OVERLAP');
    assert.equal(skipRows.length, 1, 'second trigger should get SKIP_OVERLAP');
    assert.equal(rows.filter((r) => r.outcome === 'RUN_FAILED').length, 1);

    await runner.triggerNow('reentry-test');
    assert.equal(executionCount, 2, 'next tick may run after cancellation cleanup settles');
  });

  it('records timeout failure when execute resolves gracefully from its abort handler', async () => {
    runner.register({
      id: 'graceful-abort-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 20,
        execute: async (_signal, _subjectKey, ctx) =>
          new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true })),
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('graceful-abort-test');
    const rows = ledger.query('graceful-abort-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'RUN_FAILED');
    assert.match(rows[0].error_summary, /timed out after 20ms/);
  });

  it('lets completed side effects return after a timeout', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const completed = [];
    const settleAfterTimeout = async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return value;
    };
    runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      deliver: async ({ content }) => settleAfterTimeout(`msg:${content}`),
    });
    runner.setManagedCommandWakeRecovery(async () => settleAfterTimeout('recovered'));
    runner.register({
      id: 'completed-effect-timeout-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: ['deliver', 'wake', 'chain'].map((subjectKey) => ({ signal: subjectKey, subjectKey })),
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 10,
        execute: async (_signal, subjectKey, ctx) => {
          if (subjectKey === 'deliver') {
            completed.push(await ctx.deliver({ threadId: 'thread-1', content: subjectKey, userId: 'scheduler' }));
            return;
          }
          if (subjectKey === 'wake') {
            completed.push(await ctx.managedCommandWakeRecovery('managed-task-1'));
            return;
          }
          completed.push(await ctx.deliver({ threadId: 'thread-1', content: subjectKey, userId: 'scheduler' }));
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('completed-effect-timeout-test');

    // The invoke-trigger cases this used to carry are gone with the seam itself: a wake is now one
    // atomic admission, so there is no second bound call for a timeout to race.
    assert.deepEqual(completed, ['msg:deliver', 'recovered', 'msg:chain']);
    assert.equal(
      ledger.query('completed-effect-timeout-test', 10).filter((row) => row.outcome === 'RUN_FAILED').length,
      3,
      'timeout remains terminal truth even when the completed effect returns normally',
    );
  });

  it('passes queued-delivery cancellation through the scheduler execution boundary', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const canceled = [];
    runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      cancelQueuedDelivery: async (messageId) => {
        canceled.push(messageId);
        return true;
      },
    });
    runner.register({
      id: 'cancel-queued-delivery-test',
      profile: 'awareness',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'wake', subjectKey: 'thread-1' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5_000,
        execute: async (_signal, _subjectKey, ctx) => {
          assert.equal(await ctx.cancelQueuedDelivery('wake-message-1'), true);
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('cancel-queued-delivery-test');
    assert.deepEqual(canceled, ['wake-message-1']);
  });

  it('restart after timeout does not leave a zombie execution beside the new runner', async () => {
    let oldRunnerIo = 0;
    const oldTask = {
      id: 'restart-timeout-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'old', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 25,
        execute: async (_signal, _subjectKey, ctx) => {
          const timer = setInterval(() => oldRunnerIo++, 5);
          await new Promise((resolve) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearInterval(timer);
                setTimeout(resolve, 10);
              },
              { once: true },
            );
          });
          ctx.signal.throwIfAborted();
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    };
    runner.register(oldTask);
    await runner.triggerNow(oldTask.id);
    runner.stop();

    const ioAfterOldRunnerStopped = oldRunnerIo;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(oldRunnerIo, ioAfterOldRunnerStopped, 'cancelled execution must stay stopped across restart');

    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    let newRunnerExecutions = 0;
    runner.register({
      ...oldTask,
      run: {
        ...oldTask.run,
        timeoutMs: 5_000,
        execute: async () => {
          newRunnerExecutions++;
        },
      },
    });
    await runner.triggerNow(oldTask.id);
    assert.equal(newRunnerExecutions, 1);
    assert.equal(oldRunnerIo, ioAfterOldRunnerStopped, 'new runner must not revive old execution work');
  });

  it('actor resolver sets assigned_cat_id in ledger when task has actor spec', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runnerWithResolver = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      actorResolver: (role, costTier) => {
        if (role === 'repo-watcher' && costTier === 'cheap') return 'codex';
        return null;
      },
    });
    runnerWithResolver.register({
      id: 'actor-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'pr-1' }] }),
      },
      run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
      actor: { role: 'repo-watcher', costTier: 'cheap' },
    });
    await runnerWithResolver.triggerNow('actor-test');
    const rows = ledger.query('actor-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].assigned_cat_id, 'codex');
    runnerWithResolver.stop();
  });

  it('no actor spec → assigned_cat_id is null', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runnerWithResolver = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      actorResolver: () => 'opus',
    });
    runnerWithResolver.register({
      id: 'no-actor-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
      // no actor field
    });
    await runnerWithResolver.triggerNow('no-actor-test');
    const rows = ledger.query('no-actor-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].assigned_cat_id, null);
    runnerWithResolver.stop();
  });
});

describe('TaskRunnerV2 — dynamic task first-tick deferral', () => {
  let db, ledger;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
  });

  it('registerDynamic while runner started does NOT fire immediately (interval task)', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    let executeCount = 0;

    // Start the runner first (no tasks yet)
    runner.start();

    // Now register a dynamic task with a long interval
    runner.registerDynamic(
      {
        id: 'deferred-test',
        profile: 'awareness',
        trigger: { type: 'interval', ms: 60_000 },
        admission: {
          gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
        },
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            executeCount++;
          },
        },
        state: { runLedger: 'sqlite' },
        outcome: { whenNoSignal: 'drop' },
        enabled: () => true,
      },
      'dyn-def-1',
    );

    // Wait enough for setTimeout(0) to fire if it were scheduled
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(executeCount, 0, 'dynamic task should NOT fire immediately upon registration');
    runner.stop();
  });

  it('start() still fires built-in tasks immediately (backwards compat)', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    let executeCount = 0;

    // Register task BEFORE start (simulates boot-time built-in registration)
    runner.register({
      id: 'builtin-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 60_000 },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          executeCount++;
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    runner.start();

    // Wait for setTimeout(0) to fire
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(executeCount, 1, 'built-in task should fire immediately on start()');
    runner.stop();
  });
});

describe('TaskRunnerV2 — cron sleep/wake misfire metadata', () => {
  let db, ledger, originalDateNow;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    originalDateNow = Date.now;
  });

  afterEach(() => {
    Date.now = originalDateNow;
  });

  it('watchdog merges missed cron slots into one late run with timing metadata', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    let now = Date.UTC(2026, 6, 7, 12, 0, 30, 0);
    Date.now = () => now;

    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    const schedules = [];
    runner.register({
      id: 'cron-late',
      profile: 'poller',
      trigger: { type: 'cron', expression: '* * * * *', timezone: 'UTC' },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'thread-sleep' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (_signal, _subjectKey, ctx) => {
          schedules.push(ctx.schedule);
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    runner.start();

    now = Date.UTC(2026, 6, 7, 12, 3, 10, 0);
    await runner.checkCronMisfires();

    assert.equal(schedules.length, 1, 'watchdog should fire one merged late run');
    assert.deepEqual(schedules[0], {
      triggerKind: 'cron',
      scheduledAt: '2026-07-07T12:01:00.000Z',
      firedAt: '2026-07-07T12:03:10.000Z',
      latenessMs: 130000,
      missedSlots: 2,
      late: true,
      misfirePolicy: 'merge_late_one',
    });

    const rows = ledger.query('cron-late', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].scheduled_at, '2026-07-07T12:01:00.000Z');
    assert.equal(rows[0].fired_at, '2026-07-07T12:03:10.000Z');
    assert.equal(rows[0].lateness_ms, 130000);
    assert.equal(rows[0].missed_slots, 2);
    assert.equal(rows[0].trigger_kind, 'cron');
    assert.equal(rows[0].misfire_policy, 'merge_late_one');

    await runner.checkCronMisfires();
    assert.equal(schedules.length, 1, 'already-fired slot must not duplicate on repeated watchdog scans');
    runner.stop();
  });

  it('does not mark ordinary cron timer jitter as a late catch-up run', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    let now = Date.UTC(2026, 6, 7, 12, 0, 30, 0);
    Date.now = () => now;

    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    const schedules = [];
    runner.register({
      id: 'cron-jitter',
      profile: 'poller',
      trigger: { type: 'cron', expression: '* * * * *', timezone: 'UTC' },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'thread-jitter' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (_signal, _subjectKey, ctx) => {
          schedules.push(ctx.schedule);
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    runner.start();

    now = Date.UTC(2026, 6, 7, 12, 1, 0, 3);
    await runner.checkCronMisfires();

    assert.equal(schedules.length, 1);
    assert.equal(schedules[0].latenessMs, 3);
    assert.equal(schedules[0].missedSlots, 0);
    assert.equal(schedules[0].late, false, 'sub-threshold timer jitter must not surface as catch-up copy');

    const rows = ledger.query('cron-jitter', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].lateness_ms, 3, 'raw lateness remains observable in ledger');
    runner.stop();
  });

  it('does not re-arm a cron task after stop while its run is in flight', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    let now = Date.UTC(2026, 6, 7, 12, 0, 30, 0);
    Date.now = () => now;

    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    let releaseExecute;
    let executeStarted;
    const executeStartedPromise = new Promise((resolve) => {
      executeStarted = resolve;
    });

    runner.register({
      id: 'cron-stop-inflight',
      profile: 'poller',
      trigger: { type: 'cron', expression: '* * * * *', timezone: 'UTC' },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'thread-stop' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          executeStarted();
          await new Promise((resolve) => {
            releaseExecute = resolve;
          });
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    runner.start();

    now = Date.UTC(2026, 6, 7, 12, 1, 0, 0);
    const misfire = runner.checkCronMisfires();
    await executeStartedPromise;
    runner.stop();
    releaseExecute();
    await misfire;

    assert.equal(runner.timers.size, 0, 'stop() must remain final even if an in-flight cron run finishes later');
    assert.equal(runner.cronNextSlots.size, 0, 'stopped cron tasks must not publish a fresh next slot');
  });
});

describe('TaskRunnerV2 — self-echo suppression (AC-D2)', () => {
  let db, ledger, emissionStore;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    const { EmissionStore } = await import('../../dist/infrastructure/scheduler/EmissionStore.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    emissionStore = new EmissionStore(db);
  });

  it('active emission on thread → workItem skipped with SKIP_SELF_ECHO', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, emissionStore });
    const executed = [];
    runner.register({
      id: 'echo-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [
            { signal: 'go', subjectKey: 'thread-abc123' },
            { signal: 'go', subjectKey: 'thread-def456' },
          ],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (_signal, key) => {
          executed.push(key);
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    // Record emission: echo-test posted to thread-abc123 recently
    emissionStore.record({
      originTaskId: 'echo-test',
      threadId: 'abc123',
      messageId: 'msg-1',
      suppressionMs: 60_000,
    });

    await runner.triggerNow('echo-test');

    // thread-abc123 should be skipped, thread-def456 should execute
    assert.deepEqual(executed, ['thread-def456']);
    const rows = ledger.query('echo-test', 10);
    const echoSkip = rows.find((r) => r.outcome === 'SKIP_SELF_ECHO');
    assert.ok(echoSkip, 'should have SKIP_SELF_ECHO record');
    assert.equal(echoSkip.subject_key, 'thread-abc123');
    runner.stop();
  });

  it('no emissionStore → no suppression (backwards compat)', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    const executed = [];
    runner.register({
      id: 'no-echo',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [{ signal: 'go', subjectKey: 'thread-abc123' }],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (_signal, key) => {
          executed.push(key);
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('no-echo');
    assert.deepEqual(executed, ['thread-abc123']);
    runner.stop();
  });

  it('P1-D2: successful RUN_DELIVERED on thread workItem records emission', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, emissionStore });
    runner.register({
      id: 'emit-record-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 120_000 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [{ signal: 'go', subjectKey: 'thread-abc123' }],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {},
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('emit-record-test');

    // After successful execute, pipeline should have recorded an emission
    const active = emissionStore.listActive();
    assert.equal(active.length, 1, 'should record emission after thread-scoped RUN_DELIVERED');
    assert.equal(active[0].originTaskId, 'emit-record-test');
    assert.equal(active[0].threadId, 'abc123');
    runner.stop();
  });

  it('P1-D2: failed execute does NOT record emission', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, emissionStore });
    runner.register({
      id: 'emit-fail-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 120_000 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [{ signal: 'go', subjectKey: 'thread-xyz789' }],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          throw new Error('boom');
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('emit-fail-test');

    // Failed execute should NOT record emission
    const active = emissionStore.listActive();
    assert.equal(active.length, 0, 'should NOT record emission on RUN_FAILED');
    runner.stop();
  });

  it('P1-D2: non-thread workItems do NOT record emission', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, emissionStore });
    runner.register({
      id: 'emit-pr-test',
      profile: 'poller',
      trigger: { type: 'interval', ms: 120_000 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [{ signal: 'go', subjectKey: 'pr-42' }],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {},
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    await runner.triggerNow('emit-pr-test');

    const active = emissionStore.listActive();
    assert.equal(active.length, 0, 'should NOT record emission for non-thread workItems');
    runner.stop();
  });

  it('non-thread subjectKeys are never suppressed', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, emissionStore });
    const executed = [];
    runner.register({
      id: 'pr-task',
      profile: 'poller',
      trigger: { type: 'interval', ms: 999999 },
      admission: {
        gate: async () => ({
          run: true,
          workItems: [{ signal: 'go', subjectKey: 'pr-42' }],
        }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async (_signal, key) => {
          executed.push(key);
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });

    // Even if there's somehow an emission for this task, pr- keys shouldn't be checked
    await runner.triggerNow('pr-task');
    assert.deepEqual(executed, ['pr-42']);
    runner.stop();
  });
});

describe('TaskRunnerV2 — governance controls (AC-D1)', () => {
  let db, ledger, globalControlStore;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  const makeTask = (id, overrides = {}) => ({
    id,
    profile: 'poller',
    trigger: { type: 'interval', ms: 999999 },
    admission: {
      gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
    },
    run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
    state: { runLedger: 'sqlite' },
    outcome: { whenNoSignal: 'drop' },
    enabled: () => true,
    ...overrides,
  });

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    const { GlobalControlStore } = await import('../../dist/infrastructure/scheduler/GlobalControlStore.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    globalControlStore = new GlobalControlStore(db);
  });

  it('global pause → automatic tick records SKIP_GLOBAL_PAUSE', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, globalControlStore });
    let ran = false;
    runner.register(
      makeTask('gov-test', {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            ran = true;
          },
        },
      }),
    );

    globalControlStore.setGlobalEnabled(false, 'maintenance', 'test');
    await runner.triggerNow('gov-test');

    assert.ok(!ran, 'execute should NOT have run');
    const rows = ledger.query('gov-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'SKIP_GLOBAL_PAUSE');
    runner.stop();
  });

  it('global pause → triggerNow with manual=true still executes', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, globalControlStore });
    let ran = false;
    runner.register(
      makeTask('gov-manual', {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            ran = true;
          },
        },
      }),
    );

    globalControlStore.setGlobalEnabled(false, 'maintenance', 'test');
    await runner.triggerNow('gov-manual', { manual: true });

    assert.ok(ran, 'execute SHOULD run for manual trigger');
    const rows = ledger.query('gov-manual', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'RUN_DELIVERED');
    runner.stop();
  });

  it('task override disabled → automatic tick records SKIP_TASK_OVERRIDE', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, globalControlStore });
    let ran = false;
    runner.register(
      makeTask('task-override-test', {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            ran = true;
          },
        },
      }),
    );

    globalControlStore.setTaskOverride('task-override-test', false, 'test');
    await runner.triggerNow('task-override-test');

    assert.ok(!ran, 'execute should NOT have run');
    const rows = ledger.query('task-override-test', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'SKIP_TASK_OVERRIDE');
    runner.stop();
  });

  it('task override disabled → triggerNow with manual=true still executes', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, globalControlStore });
    let ran = false;
    runner.register(
      makeTask('task-override-manual', {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            ran = true;
          },
        },
      }),
    );

    globalControlStore.setTaskOverride('task-override-manual', false, 'test');
    await runner.triggerNow('task-override-manual', { manual: true });

    assert.ok(ran, 'execute SHOULD run for manual trigger');
    const rows = ledger.query('task-override-manual', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'RUN_DELIVERED');
    runner.stop();
  });

  it('no globalControlStore → pipeline runs normally (backwards compat)', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger });
    let ran = false;
    runner.register(
      makeTask('no-store', {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            ran = true;
          },
        },
      }),
    );

    await runner.triggerNow('no-store');
    assert.ok(ran, 'should run when no globalControlStore');
    runner.stop();
  });

  it('P1-D1: getTaskSummaries() returns effectiveEnabled reflecting global pause', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, globalControlStore });
    runner.register(makeTask('sum-test'));

    // Global enabled → effectiveEnabled should be true
    let summaries = runner.getTaskSummaries();
    assert.equal(summaries[0].effectiveEnabled, true);

    // Global paused → effectiveEnabled should be false
    globalControlStore.setGlobalEnabled(false, 'test pause', 'test');
    summaries = runner.getTaskSummaries();
    assert.equal(summaries[0].effectiveEnabled, false);
    assert.equal(summaries[0].enabled, true, 'task.enabled itself unchanged');
    runner.stop();
  });

  it('P1-D1: getTaskSummaries() effectiveEnabled reflects task override', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, globalControlStore });
    runner.register(makeTask('override-sum'));

    // Task override disabled → effectiveEnabled false
    globalControlStore.setTaskOverride('override-sum', false, 'test');
    const summaries = runner.getTaskSummaries();
    assert.equal(summaries[0].effectiveEnabled, false);
    assert.equal(summaries[0].enabled, true, 'task.enabled itself unchanged');
    runner.stop();
  });
});

// ─── #605: setTimeout 32-bit overflow regression ──────────

describe('TaskRunnerV2 — cron setTimeout overflow (#605)', () => {
  let db, ledger;
  const noop = () => {};
  const logMessages = [];
  const capturingLogger = {
    info: (msg) => logMessages.push(msg),
    error: noop,
  };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    logMessages.length = 0;
  });

  it('far-future cron does NOT rapid-fire — delay is chunked (#605 regression)', async () => {
    // Bug: Node clamps setTimeout(fn, n) where n > 2^31-1 to ~1ms, causing
    // yearly crons to fire immediately in a tight loop. The fix chunks long
    // delays into MAX_TIMER_DELAY steps that only reschedule, never execute.
    //
    // Pick a month ~6 months from now so next-fire is always >24.8 days,
    // making this test deterministic year-round.
    const safeMonth = ((new Date().getMonth() + 6) % 12) + 1;
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: capturingLogger, ledger });
    let executeCount = 0;

    runner.register({
      id: 'yearly-cron',
      profile: 'awareness',
      trigger: { type: 'cron', expression: `0 0 1 ${safeMonth} *` },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          executeCount++;
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    runner.start();

    // Without the fix, Node would clamp the >24.8-day delay to ~1ms
    // and executePipeline would fire repeatedly within milliseconds.
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(executeCount, 0, 'yearly cron must NOT fire — delay should be chunked, not clamped to ~1ms');
    assert.ok(
      logMessages.some((m) => m.includes('chunking')),
      'should log chunking message for oversized delay',
    );
    const rows = ledger.query('yearly-cron', 10);
    assert.equal(rows.length, 0, 'no ledger entries — executePipeline should not have been called');
    runner.stop();
  });

  it('cancelled cron task does not resurrect via chunk callback', async () => {
    // When a long-delay cron enters the chunking path, stopping the runner
    // must prevent the chunk callback from rescheduling the task.
    const safeMonth = ((new Date().getMonth() + 6) % 12) + 1;
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: capturingLogger, ledger });
    let executeCount = 0;

    runner.register({
      id: 'cancel-yearly',
      profile: 'awareness',
      trigger: { type: 'cron', expression: `0 0 1 ${safeMonth} *` },
      admission: {
        gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'k' }] }),
      },
      run: {
        overlap: 'skip',
        timeoutMs: 5000,
        execute: async () => {
          executeCount++;
        },
      },
      state: { runLedger: 'sqlite' },
      outcome: { whenNoSignal: 'drop' },
      enabled: () => true,
    });
    runner.start();

    // Verify chunking was entered
    assert.ok(
      logMessages.some((m) => m.includes('cancel-yearly') && m.includes('chunking')),
      'should enter chunking path',
    );

    // Stop the runner — clears all timers and timers map
    runner.stop();

    // After stop, timers.has(task.id) returns false, so even if a chunk
    // callback somehow fired it would not reschedule or execute.
    assert.equal(executeCount, 0, 'execute must not run after stop');
  });
});

// ─── #415: once trigger ─────────────────────────────────────

describe('TaskRunnerV2 — once trigger (#415)', () => {
  let db, ledger, dynamicTaskStore;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    const { DynamicTaskStore } = await import('../../dist/infrastructure/scheduler/DynamicTaskStore.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    dynamicTaskStore = new DynamicTaskStore(db);
  });

  const makeOnceTask = (id, fireAt, overrides = {}) => ({
    id,
    profile: 'awareness',
    trigger: { type: 'once', fireAt },
    admission: {
      gate: async () => ({ run: true, workItems: [{ signal: 'go', subjectKey: 'once-k' }] }),
    },
    run: { overlap: 'skip', timeoutMs: 5000, execute: async () => {} },
    state: { runLedger: 'sqlite' },
    outcome: { whenNoSignal: 'drop' },
    enabled: () => true,
    ...overrides,
  });

  it('once trigger fires after delay and records RUN_DELIVERED', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    let executed = false;

    runner.registerDynamic(
      makeOnceTask('once-fire', Date.now() + 80, {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            executed = true;
          },
        },
      }),
      'dyn-once-1',
    );
    runner.start();
    await new Promise((r) => setTimeout(r, 200));

    assert.ok(executed, 'once task should have fired');
    const rows = ledger.query('once-fire', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'RUN_DELIVERED');
    runner.stop();
  });

  it('retries an active hold-ball once task after RUN_FAILED instead of retiring its wake', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const taskId = 'hold-ball-retry-after-run-failure';
    const fireAt = Date.now() + 20;
    let attempts = 0;
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      retryableHoldFailureDelayMs: 20,
    });
    dynamicTaskStore.insert({
      id: taskId,
      templateId: 'reminder',
      trigger: { type: 'once', fireAt },
      params: {
        message: 'managed wake',
        holdLifecycle: {
          mode: 'wake_when',
          status: 'active',
          managedCommand: { state: 'condition_met', command: 'pnpm gate', startedAt: fireAt - 1_000 },
        },
      },
      display: { label: 'managed wake', category: 'system' },
      deliveryThreadId: 'thread-managed-retry',
      enabled: true,
      createdBy: 'hold-ball:codex-sol',
      createdAt: new Date().toISOString(),
    });
    runner.registerDynamic(
      makeOnceTask(taskId, fireAt, {
        run: {
          overlap: 'skip',
          timeoutMs: 5_000,
          execute: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error('delivery failed before durable settlement');
          },
        },
      }),
      taskId,
    );

    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 180));

    assert.equal(attempts, 2);
    assert.deepEqual(
      ledger
        .query(taskId, 10)
        .map((row) => row.outcome)
        .sort(),
      ['RUN_DELIVERED', 'RUN_FAILED'],
    );
    assert.ok(dynamicTaskStore.getById(taskId), 'durable managed-command receipt remains recovery-owned');
    runner.stop();
  });

  it('once trigger auto-retires: unregisters from runner + removes from store', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });

    // Seed the dynamic store so retire can clean it up
    dynamicTaskStore.insert({
      id: 'dyn-retire-1',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt: Date.now() + 50 },
      params: { message: 'test' },
      display: { label: 'test', category: 'system' },
      deliveryThreadId: null,
      enabled: true,
      createdBy: 'test',
      createdAt: new Date().toISOString(),
    });

    runner.registerDynamic(makeOnceTask('dyn-retire-1', Date.now() + 50), 'dyn-retire-1');
    runner.start();
    await new Promise((r) => setTimeout(r, 250));

    // Should be unregistered from runner
    assert.ok(
      !runner.getRegisteredTasks().includes('dyn-retire-1'),
      'task should be unregistered after once execution',
    );
    // Should be removed from store
    assert.equal(
      dynamicTaskStore.getById('dyn-retire-1'),
      null,
      'task should be removed from DynamicTaskStore after once execution',
    );
    runner.stop();
  });

  it('suppresses retired hold-ball once task before stale wake execution', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    let executed = false;
    const fireAt = Date.now() + 50;

    dynamicTaskStore.insert({
      id: 'hold-ball-retired-race',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt },
      params: {
        message: 'should not wake',
        holdLifecycle: {
          mode: 'timer',
          status: 'retired_by_event',
          subjectKey: 'pr:owner/repo#42',
          expectedSignalKey: 'review_posted',
          wakeAt: fireAt,
          createdBy: 'hold-ball:codex',
          resolvedBy: {
            sourceKind: 'review_feedback',
            sourceMessageId: 'msg-review-1',
            subjectKey: 'pr:owner/repo#42',
            expectedSignalKey: 'review_posted',
            at: Date.now(),
          },
        },
      },
      display: { label: '持球唤醒 (codex)', category: 'system' },
      deliveryThreadId: 'thread-retired',
      enabled: false,
      createdBy: 'hold-ball:codex',
      createdAt: new Date().toISOString(),
    });

    runner.registerDynamic(
      makeOnceTask('hold-ball-retired-race', fireAt, {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            executed = true;
          },
        },
      }),
      'hold-ball-retired-race',
    );
    runner.start();
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(executed, false, 'retired hold must not deliver a stale wake');
    assert.ok(!runner.getRegisteredTasks().includes('hold-ball-retired-race'), 'retired hold should leave runtime');
    assert.equal(dynamicTaskStore.getById('hold-ball-retired-race').enabled, false, 'tombstone should remain readable');
    runner.stop();
  });

  it('live-registered once trigger with past fireAt fires immediately (processing delay)', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    let executed = false;

    // Live registration (not hydration) — should fire even if slightly past
    runner.registerDynamic(
      makeOnceTask('once-past', Date.now() - 5000, {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            executed = true;
          },
        },
      }),
      'dyn-past-1',
    );
    runner.start();
    await new Promise((r) => setTimeout(r, 100));

    assert.ok(executed, 'live-registered once task with past fireAt should fire immediately');
    runner.stop();
  });

  it('hydrated once trigger with past fireAt is cancelled (missed window, not executed)', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    let executed = false;

    // Seed the store with a past-due once task (simulates restart scenario)
    const pastFireAt = Date.now() - 60_000;
    dynamicTaskStore.insert({
      id: 'dyn-missed-1',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt: pastFireAt },
      params: { message: 'should not fire' },
      display: { label: '错过的提醒', category: 'system' },
      deliveryThreadId: null,
      enabled: true,
      createdBy: 'test',
      createdAt: new Date(pastFireAt - 60_000).toISOString(),
    });

    // Provide a template that tracks execution
    const templateGetter = {
      get: (id) => {
        if (id !== 'reminder') return null;
        return {
          templateId: 'reminder',
          label: 'Reminder',
          category: 'system',
          description: 'test',
          subjectKind: 'none',
          defaultTrigger: { type: 'cron', expression: '0 9 * * *' },
          paramSchema: {},
          createSpec: (instanceId, params) =>
            makeOnceTask(instanceId, params.trigger.fireAt, {
              run: {
                overlap: 'skip',
                timeoutMs: 5000,
                execute: async () => {
                  executed = true;
                },
              },
            }),
        };
      },
    };

    const loaded = runner.hydrateDynamic(dynamicTaskStore, templateGetter);

    // Should NOT have been loaded
    assert.equal(loaded, 0, 'past-due once task should not be hydrated');

    // Should be removed from store
    assert.equal(dynamicTaskStore.getById('dyn-missed-1'), null, 'past-due once task should be removed from store');

    // Should NOT be registered in runner
    assert.ok(!runner.getRegisteredTasks().includes('dyn-missed-1'), 'past-due once task should not be in runner');

    // Should have recorded SKIP_MISSED_WINDOW in ledger
    const rows = ledger.query('dyn-missed-1', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'SKIP_MISSED_WINDOW');

    // Execute should never have been called
    assert.ok(!executed, 'past-due once task should NOT execute');
    runner.stop();
  });

  it('hydrates a still-valid past-due timer hold and delivers once with original timing', async () => {
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const deliveries = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        return 'message-late-hold';
      },
    });
    const now = Date.now();
    const fireAt = now - 60_000;
    const slaUntilMs = now + 60_000;
    const id = 'hold-ball-offline-timer';
    dynamicTaskStore.insert(
      {
        id,
        templateId: 'reminder',
        trigger: { type: 'once', fireAt },
        params: {
          message: 'resume the exact held work',
          targetCatId: 'codex-sol',
          triggerUserId: 'user-1',
          holdLifecycle: {
            mode: 'timer',
            status: 'active',
            await: {
              v: 1,
              generation: 1,
              subjectRef: `timer:${id}`,
              ownerFence: { kind: 'containing_task', generation: 1 },
              baseline: { kind: 'timer', capturedAt: fireAt - 1_000, fireAt },
              continuation: {
                when: [{ kind: 'timer_elapsed' }],
                // biome-ignore lint/suspicious/noThenProperty: F280 continuation contract field.
                then: 'resume the exact held work',
              },
              autoRenew: false,
              expiresAt: slaUntilMs,
              createdAt: fireAt - 1_000,
              provenance: 'explicit_registration',
            },
            waitSourceRef: {
              kind: 'task',
              value: 'task-1',
              expectedSignal: 'managed_command_complete',
              slaUntilMs,
            },
            wakeAt: fireAt,
            createdBy: 'hold-ball:codex-sol',
          },
        },
        display: { label: '持球唤醒 (codex-sol)', category: 'system' },
        deliveryThreadId: 'thread-hold',
        enabled: true,
        createdBy: 'hold-ball:codex-sol',
        createdAt: new Date(fireAt - 1_000).toISOString(),
      },
      'strict',
    );

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 1);
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].idempotencyKey, `hold-ball-wake:${id}`);
    assert.equal(deliveries[0].targetCatId, 'codex-sol');
    assert.match(deliveries[0].content, /补拍/);
    assert.match(deliveries[0].content, new RegExp(new Date(fireAt).toISOString().slice(0, 16)));
    const tombstone = dynamicTaskStore.getById(id);
    assert.ok(tombstone, 'timer hold disposition remains durable');
    assert.equal(tombstone.enabled, false);
    assert.equal(tombstone.params.holdLifecycle.status, 'fired');
    assert.equal(tombstone.params.holdLifecycle.wakeAt, fireAt);
    assert.ok(tombstone.params.holdLifecycle.latenessMs >= 60_000);
    runner.stop();
  });

  it('persists an expired offline timer hold disposition without delivering it', async () => {
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const deliveries = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        return 'unexpected';
      },
    });
    const fireAt = Date.now() - 120_000;
    const id = 'hold-ball-expired-offline';
    dynamicTaskStore.insert(
      {
        id,
        templateId: 'reminder',
        trigger: { type: 'once', fireAt },
        params: {
          message: 'expired hold',
          holdLifecycle: {
            mode: 'timer',
            status: 'active',
            await: {
              v: 1,
              generation: 1,
              subjectRef: `timer:${id}`,
              ownerFence: { kind: 'containing_task', generation: 1 },
              baseline: { kind: 'timer', capturedAt: fireAt - 1_000, fireAt },
              continuation: {
                when: [{ kind: 'timer_elapsed' }],
                // biome-ignore lint/suspicious/noThenProperty: F280 continuation contract field.
                then: 'do not run',
              },
              autoRenew: false,
              expiresAt: fireAt + 30_000,
              createdAt: fireAt - 1_000,
              provenance: 'explicit_registration',
            },
            waitSourceRef: {
              kind: 'task',
              value: 'task-1',
              expectedSignal: 'managed_command_complete',
              slaUntilMs: fireAt + 30_000,
            },
            wakeAt: fireAt,
            createdBy: 'hold-ball:codex-sol',
          },
        },
        display: { label: 'expired hold', category: 'system' },
        deliveryThreadId: 'thread-hold',
        enabled: true,
        createdBy: 'hold-ball:codex-sol',
        createdAt: new Date(fireAt - 1_000).toISOString(),
      },
      'strict',
    );

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 0);
    assert.equal(deliveries.filter((input) => input.targetCatId).length, 0, 'expiry never wakes the owner');
    assert.equal(deliveries[0]?.source?.meta?.phase, 'status', 'missed hold status is a receipt, not a wake');
    const tombstone = dynamicTaskStore.getById(id);
    assert.ok(tombstone);
    assert.equal(tombstone.enabled, false);
    assert.equal(tombstone.params.holdLifecycle.status, 'retired_expired');
    runner.stop();
  });

  it('hydrates a past-due running managed command into its durable fallback path', async () => {
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const recovered = [];
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    runner.setManagedCommandWakeRecovery(async (taskId) => {
      recovered.push(taskId);
      return 'pending';
    });
    const pastFireAt = Date.now() - 60_000;
    dynamicTaskStore.insert({
      id: 'hold-ball-managed-running',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt: pastFireAt },
      params: {
        message: 'managed fallback',
        holdLifecycle: {
          mode: 'wake_when',
          status: 'active',
          managedCommand: { state: 'command_running', command: 'pnpm gate', startedAt: pastFireAt - 1_000 },
        },
      },
      display: { label: 'managed fallback', category: 'system' },
      deliveryThreadId: 'thread-managed',
      enabled: true,
      createdBy: 'hold-ball:codex-sol',
      createdAt: new Date(pastFireAt - 1_000).toISOString(),
    });

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 1);
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepEqual(recovered, ['hold-ball-managed-running']);
    assert.ok(dynamicTaskStore.getById('hold-ball-managed-running'), 'recovery-owned receipt must stay durable');
    assert.ok(!runner.getRegisteredTasks().includes('hold-ball-managed-running'));
    runner.stop();
  });

  it('leaves a past-due dispatch-pending managed receipt exclusively to recovery', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    const pastFireAt = Date.now() - 60_000;
    dynamicTaskStore.insert({
      id: 'hold-ball-managed-pending',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt: pastFireAt },
      params: {
        message: 'managed fallback',
        holdLifecycle: {
          mode: 'wake_when',
          status: 'active',
          managedCommand: { state: 'dispatch_pending', command: 'pnpm gate', startedAt: pastFireAt - 1_000 },
        },
      },
      display: { label: 'managed fallback', category: 'system' },
      deliveryThreadId: 'thread-managed',
      enabled: true,
      createdBy: 'hold-ball:codex-sol',
      createdAt: new Date(pastFireAt - 1_000).toISOString(),
    });

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => null }), 0);
    assert.ok(
      dynamicTaskStore.getById('hold-ball-managed-pending'),
      'pending receipt must not be missed-window retired',
    );
    assert.ok(!runner.getRegisteredTasks().includes('hold-ball-managed-pending'));
    runner.stop();
  });

  it('hydrated once trigger with past fireAt sends missed-window notification', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const notifyCalls = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      notifyLifecycle: (notice) => notifyCalls.push(notice),
    });

    const pastFireAt = Date.now() - 120_000;
    dynamicTaskStore.insert({
      id: 'dyn-notify-1',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt: pastFireAt },
      params: { message: 'weather check', triggerUserId: 'user-42' },
      display: { label: '天气查询', category: 'system' },
      deliveryThreadId: 'thread-abc',
      enabled: true,
      createdBy: 'opus',
      createdAt: new Date(pastFireAt - 60_000).toISOString(),
    });

    const templateGetter = { get: () => null };
    runner.hydrateDynamic(dynamicTaskStore, templateGetter);

    assert.equal(notifyCalls.length, 1, 'should have sent missed-window notification');
    assert.equal(notifyCalls[0].threadId, 'thread-abc');
    assert.equal(notifyCalls[0].userId, 'user-42');
    assert.equal(notifyCalls[0].toast.lifecycleEvent, 'missed_window');
    assert.ok(notifyCalls[0].toast.title.includes('错过执行窗口'), 'notification title should mention missed window');
    assert.ok(notifyCalls[0].toast.message.includes('天气查询'), 'notification should include task label');
    assert.ok(notifyCalls[0].toast.message.includes('自动取消'), 'notification should explain auto-cancel');
    runner.stop();
  });

  it('hydrated missed hold-ball once task persists shared lifecycle status before retiring', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const deliveries = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        return 'message-hold-missed';
      },
    });

    const pastFireAt = Date.now() - 120_000;
    dynamicTaskStore.insert({
      id: 'hold-ball-missed-1',
      templateId: 'reminder',
      trigger: { type: 'once', fireAt: pastFireAt },
      params: { message: 'wake me', targetCatId: 'codex', triggerUserId: 'user-42' },
      display: { label: '持球唤醒 (codex)', category: 'system' },
      deliveryThreadId: 'thread-hold-missed',
      enabled: true,
      createdBy: 'hold-ball:codex',
      createdAt: new Date(pastFireAt - 60_000).toISOString(),
    });

    runner.hydrateDynamic(dynamicTaskStore, { get: () => null });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(dynamicTaskStore.getById('hold-ball-missed-1'), null, 'missed hold-ball task should be retired');
    assert.equal(deliveries.length, 1, 'missed hold-ball task should persist one lifecycle status');
    assert.equal(deliveries[0].threadId, 'thread-hold-missed');
    assert.equal(deliveries[0].userId, 'user-42');
    assert.equal(deliveries[0].idempotencyKey, 'hold-ball-missed:hold-ball-missed-1');
    // A missed wake window is terminal even though it is announced under the
    // generic `status` phase — which is exactly why cancelability is stated by
    // the producer here rather than inferred from `phase` by the card.
    assert.deepEqual(deliveries[0].source.meta, {
      managedHold: true,
      phase: 'status',
      cancelable: false,
      taskId: 'hold-ball-missed-1',
      threadId: 'thread-hold-missed',
      catId: 'codex',
    });
    runner.stop();
  });

  it('once trigger does NOT fire before fireAt', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    let executed = false;

    runner.registerDynamic(
      makeOnceTask('once-future', Date.now() + 10_000, {
        run: {
          overlap: 'skip',
          timeoutMs: 5000,
          execute: async () => {
            executed = true;
          },
        },
      }),
      'dyn-future-1',
    );
    runner.start();
    await new Promise((r) => setTimeout(r, 100));

    assert.ok(!executed, 'once task should NOT fire before fireAt');
    runner.stop();
  });

  it('getTaskSummaries includes once trigger info', async () => {
    const { TaskRunnerV2 } = await import('../../dist/infrastructure/scheduler/TaskRunnerV2.js');
    const runner = new TaskRunnerV2({ logger: silentLogger, ledger, dynamicTaskStore });
    const fireAt = Date.now() + 60_000;

    runner.registerDynamic(makeOnceTask('once-summary', fireAt), 'dyn-sum-1');

    const summaries = runner.getTaskSummaries();
    const s = summaries.find((t) => t.id === 'once-summary');
    assert.ok(s, 'should find once task in summaries');
    assert.equal(s.trigger.type, 'once');
    assert.equal(s.trigger.fireAt, fireAt);
    assert.equal(s.source, 'dynamic');
    runner.stop();
  });
});

// ─── F323 Phase A: timer hold offline recovery — production/fault matrix ────

describe('TaskRunnerV2 — timer hold offline recovery (F323)', () => {
  let db, ledger, dynamicTaskStore;
  const noop = () => {};
  const silentLogger = { info: noop, error: noop };

  beforeEach(async () => {
    db = new Database(':memory:');
    const { initializeHostSchedulerSchema } = await import(
      '../../dist/infrastructure/scheduler/schema/host-scheduler-schema.js'
    );
    const { RunLedger } = await import('../../dist/infrastructure/scheduler/RunLedger.js');
    const { DynamicTaskStore } = await import('../../dist/infrastructure/scheduler/DynamicTaskStore.js');
    initializeHostSchedulerSchema(db);
    ledger = new RunLedger(db);
    dynamicTaskStore = new DynamicTaskStore(db);
  });

  const makeTimerHoldDef = ({ id, fireAt, slaUntilMs, lifecycleOverrides = {}, enabled = true }) => ({
    id,
    templateId: 'reminder',
    trigger: { type: 'once', fireAt },
    params: {
      message: 'resume the exact held work',
      targetCatId: 'codex-sol',
      triggerUserId: 'user-1',
      holdLifecycle: {
        mode: 'timer',
        status: 'active',
        await: {
          v: 1,
          generation: 1,
          subjectRef: `timer:${id}`,
          ownerFence: { kind: 'containing_task', generation: 1 },
          baseline: { kind: 'timer', capturedAt: fireAt - 1_000, fireAt },
          continuation: {
            when: [{ kind: 'timer_elapsed' }],
            // biome-ignore lint/suspicious/noThenProperty: F280 continuation contract field.
            then: 'resume the exact held work',
          },
          autoRenew: false,
          expiresAt: slaUntilMs,
          createdAt: fireAt - 1_000,
          provenance: 'explicit_registration',
        },
        waitSourceRef: {
          kind: 'task',
          value: 'task-1',
          expectedSignal: 'managed_command_complete',
          slaUntilMs,
        },
        wakeAt: fireAt,
        createdBy: 'hold-ball:codex-sol',
        ...lifecycleOverrides,
      },
    },
    display: { label: '持球唤醒 (codex-sol)', category: 'system' },
    deliveryThreadId: 'thread-hold',
    enabled,
    createdBy: 'hold-ball:codex-sol',
    createdAt: new Date(fireAt - 1_000).toISOString(),
  });

  it('retires a timer hold missing owner provenance as retired_invalid with zero delivery', async () => {
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const deliveries = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        return 'unexpected';
      },
    });
    const now = Date.now();
    const fireAt = now - 60_000;
    const id = 'hold-ball-no-provenance';
    // Insert WITHOUT the strict provenance argument — provenance normalizes to 'unknown'
    dynamicTaskStore.insert(makeTimerHoldDef({ id, fireAt, slaUntilMs: now + 60_000 }));
    assert.equal(dynamicTaskStore.getPrivateOwnerAuthProvenance(id), 'unknown');

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 0);
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(deliveries.filter((input) => input.targetCatId).length, 0, 'unknown provenance must never wake');
    assert.ok(deliveries.every((input) => input.source?.meta?.phase === 'status'));
    assert.ok(!runner.getRegisteredTasks().includes(id));
    const rows = ledger.query(id, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'SKIP_MISSED_WINDOW');
    const tombstone = dynamicTaskStore.getById(id);
    assert.ok(tombstone, 'invalid hold disposition must stay durable');
    assert.equal(tombstone.enabled, false);
    assert.equal(tombstone.params.holdLifecycle.status, 'retired_invalid');
    assert.equal(tombstone.params.holdLifecycle.dispositionReason, 'owner_auth_unknown');
    assert.equal(typeof tombstone.params.holdLifecycle.retiredAt, 'number');
    runner.stop();
  });

  it('re-arms a recoverable timer hold after RUN_FAILED and fires exactly once after recovery', async () => {
    const policy = { mode: 'callback_allowlist', allowedCallbackRoutes: ['POST /api/callbacks/hold-ball'] };
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const logMessages = [];
    const capturingLogger = { info: (msg) => logMessages.push(msg), error: noop };
    const deliveries = [];
    const { connectorDeliveryHarness } = await import('../helpers/connector-delivery-harness.js');
    const harness = connectorDeliveryHarness();
    harness.failNextDeliveries(1);
    const runner = new TaskRunnerV2({
      logger: capturingLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        if (!input.targetCatId) return `status-${deliveries.length}`;
        const result = await harness.delivery.deliver({
          ownerUserId: input.userId,
          threadId: input.threadId,
          targetCatId: input.targetCatId,
          idempotencyKey: input.idempotencyKey,
          source: input.source,
          sourceCategory: input.sourceCategory,
          content: input.content,
          ownerAuthProvenance: input.ownerAuthProvenance,
          toolExecutionPolicy: input.toolExecutionPolicy,
        });
        assert.ok(result.message?.id, 'successful admission carries its durable message');
        return result.message.id;
      },
    });
    const now = Date.now();
    const fireAt = now - 60_000;
    const slaUntilMs = now + 60_000;
    const id = 'hold-ball-not-admitted-retry';
    dynamicTaskStore.insert(makeTimerHoldDef({ id, fireAt, slaUntilMs }), {
      ownerAuthProvenance: 'strict',
      toolExecutionPolicy: policy,
    });

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 1);
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 120));

    // Real canonical admission failed; the status receipt cannot settle the wake obligation.
    assert.equal(deliveries.filter((input) => input.targetCatId).length, 1);
    assert.equal(harness.wakes.length, 0);
    let rows = ledger.query(id, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'RUN_FAILED');
    assert.match(rows[0].error_summary, /queue admission unavailable/);
    assert.ok(
      logMessages.some((m) => m.includes(id) && m.includes('RUN_FAILED') && m.includes('retrying in 30000ms')),
      'recoverable failure should re-arm with the ~30s retry timer',
    );
    assert.ok(runner.timers.has(id), 'retry timer should be armed');
    assert.ok(runner.getRegisteredTasks().includes(id), 'failed hold must stay registered, not retired');
    const current = dynamicTaskStore.getById(id);
    assert.equal(current.enabled, true, 'failed hold must not be tombstoned yet');
    assert.equal(current.params.holdLifecycle.status, 'active');

    // Recovery: wake admitted now → re-arm to fire immediately → single durable fired disposition
    runner.rescheduleOnce(id, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.equal(harness.wakes.length, 1);
    assert.equal(harness.admitted('thread-hold', 'user-1').length, 1);
    const wakeAttempts = deliveries.filter((input) => input.targetCatId);
    assert.equal(wakeAttempts.length, 2, 'retry uses the original wake identity');
    assert.ok(wakeAttempts.every((input) => input.idempotencyKey === `hold-ball-wake:${id}`));
    assert.ok(wakeAttempts.every((input) => JSON.stringify(input.toolExecutionPolicy) === JSON.stringify(policy)));
    assert.deepEqual(harness.admitted('thread-hold', 'user-1')[0].execution.readOnlyToolPolicy, policy);
    rows = ledger.query(id, 10);
    assert.equal(rows[0].outcome, 'RUN_DELIVERED');
    const tombstone = dynamicTaskStore.getById(id);
    assert.ok(tombstone, 'timer hold disposition remains durable');
    assert.equal(tombstone.enabled, false);
    assert.equal(tombstone.params.holdLifecycle.status, 'fired');
    assert.equal(tombstone.params.holdLifecycle.wakeAt, fireAt);
    assert.equal(tombstone.params.holdLifecycle.scheduledAt, fireAt);
    assert.ok(tombstone.params.holdLifecycle.latenessMs >= 60_000);
    assert.ok(tombstone.params.holdLifecycle.firedAt >= fireAt);
    assert.ok(!runner.getRegisteredTasks().includes(id), 'fired hold must leave the runtime');
    runner.stop();
  });

  it('does not replay a consumed fired tombstone on hydrate', async () => {
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const deliveries = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        return 'unexpected';
      },
    });
    const now = Date.now();
    const fireAt = now - 120_000;
    const id = 'hold-ball-consumed-fired';
    dynamicTaskStore.insert(
      makeTimerHoldDef({
        id,
        fireAt,
        slaUntilMs: now - 60_000,
        enabled: false,
        lifecycleOverrides: {
          status: 'fired',
          firedAt: now - 60_000,
          scheduledAt: fireAt,
          latenessMs: 60_000,
        },
      }),
      'strict',
    );

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 0);
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(deliveries.length, 0, 'consumed hold must not deliver again');
    assert.ok(!runner.getRegisteredTasks().includes(id));
    assert.equal(ledger.query(id, 10).length, 0, 'consumed tombstone must not produce new ledger rows');
    const tombstone = dynamicTaskStore.getById(id);
    assert.ok(tombstone, 'fired tombstone must stay readable, not resurrected or deleted');
    assert.equal(tombstone.enabled, false);
    assert.equal(tombstone.params.holdLifecycle.status, 'fired');
    assert.equal(tombstone.params.holdLifecycle.scheduledAt, fireAt);
    assert.equal(tombstone.params.holdLifecycle.latenessMs, 60_000);
    runner.stop();
  });

  it('cleans up a still-enabled hold retired_by_replacement while offline without delivery', async () => {
    const [{ TaskRunnerV2 }, { reminderTemplate }] = await Promise.all([
      import('../../dist/infrastructure/scheduler/TaskRunnerV2.js'),
      import('../../dist/infrastructure/scheduler/templates/reminder.js'),
    ]);
    const deliveries = [];
    const runner = new TaskRunnerV2({
      logger: silentLogger,
      ledger,
      dynamicTaskStore,
      deliver: async (input) => {
        deliveries.push(input);
        return 'unexpected';
      },
    });
    const now = Date.now();
    const fireAt = now - 60_000;
    const id = 'hold-ball-replaced-offline';
    dynamicTaskStore.insert(
      makeTimerHoldDef({
        id,
        fireAt,
        slaUntilMs: now + 60_000,
        lifecycleOverrides: { status: 'retired_by_replacement' },
      }),
      'strict',
    );

    assert.equal(runner.hydrateDynamic(dynamicTaskStore, { get: () => reminderTemplate }), 0);
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(deliveries.filter((input) => input.targetCatId).length, 0, 'replaced hold must not wake');
    assert.ok(deliveries.every((input) => input.source?.meta?.phase === 'status'));
    assert.ok(!runner.getRegisteredTasks().includes(id));
    const rows = ledger.query(id, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'SKIP_MISSED_WINDOW');
    assert.equal(
      dynamicTaskStore.getById(id),
      null,
      'inactive hold should settle into the cleanup disposition (removed from store)',
    );
    runner.stop();
  });
});
