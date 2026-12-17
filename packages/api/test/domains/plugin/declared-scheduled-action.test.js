import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModuleHostInvocation } from '../../../dist/domains/plugin/builtin-runtime/carriers/module-host-invocation.js';
import {
  currentPluginCallContext,
  withPluginCallContext,
} from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { currentScheduledAction } from '../../../dist/domains/plugin/carrier/plugin-schedule-context.js';
import { DeclaredRuntimeContributions } from '../../../dist/domains/plugin/declared/declared-runtime-contributions.js';
import { scheduleTask } from '../../../dist/domains/plugin/declared/declared-schedule-task.js';
import { createPluginSchedules } from '../../../dist/domains/plugin/host-surface/neutral/plugin-schedules.js';

test('a declared occurrence carries its exact identity and cannot be replayed from an ordinary action', async () => {
  const instance = 'installed-fixture';
  const activation = new AbortController();
  const run = new AbortController();
  const schedule = {
    id: 'periodic-tally',
    schedule: { kind: 'interval', everyMs: 60_000 },
    action: { method: 'work.tally', params: { sample: true } },
    policy: { overlap: 'skip', timeoutMs: 1000 },
  };
  const records = [];
  const { invoke } = createModuleHostInvocation({
    runtime: {
      actions: (id) =>
        id === instance
          ? {
              'work.tally': (value, caller) => {
                records.push({ value, caller });
              },
            }
          : undefined,
    },
  });
  const task = scheduleTask(
    {
      instance: { pluginInstanceId: instance },
      packageRecord: { pluginId: 'fixture.calendar' },
    },
    schedule,
    invoke,
    activation.signal,
    () => 'Asia/Shanghai',
  );
  const action = {
    occurrenceId: 'occurrence-123',
    signal: run.signal,
    schedule: { scheduledAt: '2026-12-08T12:00:00.000Z' },
  };
  const gate = await task.admission.gate();
  await task.run.execute(gate.workItems[0].signal, 'periodic-tally', action);
  assert.deepEqual(records[0]?.caller.schedule, {
    contributionId: 'periodic-tally',
    occurrenceId: 'occurrence-123',
    scheduledAt: '2026-12-08T12:00:00.000Z',
    timeZone: 'Asia/Shanghai',
  });
  assert.deepEqual(records[0]?.value, { sample: true });
  assert.equal(records[0]?.caller.signal.aborted, true);
  await invoke(instance, 'work.tally', { schedule: records[0].caller.schedule });
  assert.equal(records[1].caller, undefined);
  activation.abort();
  assert.equal(task.enabled(), false);
  await assert.rejects(task.run.execute({}, 'periodic-tally', action), { name: 'AbortError' });
  assert.equal(records.length, 2);
});

test('an owner can submit only this installation’s fixed declared schedule', async () => {
  const taskById = new Map();
  const inflight = [];
  const calls = [];
  const owner = {
    userId: 'owner',
    catId: 'user',
    threadId: 'default',
    invocationId: 'library-owner',
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const runtime = new DeclaredRuntimeContributions({
    taskRunner: {
      registerPostStart(task) {
        taskById.set(task.id, task);
      },
      unregister(id) {
        return taskById.delete(id);
      },
      triggerNow(id, options) {
        assert.equal(options, undefined);
        const task = taskById.get(id);
        assert.ok(task.enabled());
        const occurrence = new AbortController();
        const started = (async () => {
          const gate = await task.admission.gate();
          await task.run.execute(gate.workItems[0].signal, 'tally', {
            occurrenceId: id + ':occurrence',
            signal: occurrence.signal,
          });
          return 'executed';
        })();
        inflight.push(started);
        return started;
      },
    },
  });
  const admit = (id) => ({
    instance: { pluginInstanceId: id, packageDigest: id + ':digest' },
    packageRecord: {
      pluginId: 'fixture.' + id,
      manifest: {
        contributions: [
          {
            type: 'schedule',
            id: 'tally',
            schedule: { kind: 'interval', everyMs: 60_000 },
            action: { method: 'work.tally', params: { source: id } },
            policy: { overlap: 'skip', timeoutMs: 1000 },
          },
        ],
      },
    },
  });
  let secondStarted;
  const second = new Promise((resolve) => {
    secondStarted = resolve;
  });
  const invoke = async (instanceId, method, params) => {
    assert.equal(currentPluginCallContext(instanceId), undefined);
    const occurrence = currentScheduledAction(instanceId, method);
    assert.equal(occurrence?.contributionId, 'tally');
    calls.push({ instanceId, params });
    if (instanceId === 'two') {
      secondStarted();
      await new Promise((resolve) => occurrence.signal.addEventListener('abort', resolve, { once: true }));
      assert.equal(occurrence.signal.aborted, true);
    }
  };
  await runtime.activate(admit('one'), invoke);
  await runtime.activate(admit('two'), invoke);
  const scoped = (id, digest = id + ':digest') =>
    createPluginSchedules({
      pluginInstanceId: id,
      ownerUserId: 'owner',
      async assertCurrent() {},
      trigger: (contribution) => runtime.triggerSchedule(id, digest, contribution),
    });
  const one = scoped('one');
  const two = scoped('two');
  const input = { contributionId: 'tally' };
  await assert.rejects(one.triggerOwn(input), /current owner/);
  await assert.rejects(
    withPluginCallContext('two', owner, () => one.triggerOwn(input)),
    /current owner/,
  );
  for (const context of [
    { ...owner, userId: 'different' },
    { ...owner, catId: 'cat' },
    { ...owner, ownerAuthProvenance: 'compatibility_fallback' },
    { ...owner, readOnlyOpening: true },
  ]) {
    await assert.rejects(
      withPluginCallContext('one', context, () => one.triggerOwn(input)),
      /current owner/,
    );
  }
  await assert.rejects(withPluginCallContext('one', owner, () => one.triggerOwn({ ...input, text: 'arbitrary' })));
  await assert.rejects(
    withPluginCallContext('one', owner, () => one.triggerOwn({ contributionId: 'not-declared' })),
    /not declared/,
  );
  await assert.rejects(
    withPluginCallContext('one', owner, () => scoped('one', 'revoked-digest').triggerOwn(input)),
    /activation is unavailable/,
  );
  await withPluginCallContext('one', owner, () => one.triggerOwn(input));
  await inflight[0];
  assert.deepEqual(calls, [{ instanceId: 'one', params: { source: 'one' } }]);
  await withPluginCallContext('two', owner, () => two.triggerOwn(input));
  await second;
  await runtime.deactivate('two');
  await inflight[1];
  assert.deepEqual(calls[1], { instanceId: 'two', params: { source: 'two' } });
  await assert.rejects(
    withPluginCallContext('two', owner, () => two.triggerOwn(input)),
    /activation is unavailable/,
  );
  await runtime.deactivate('one');
});
