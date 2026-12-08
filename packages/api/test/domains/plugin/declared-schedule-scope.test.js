import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { currentPluginScheduleContext } from '../../../dist/domains/plugin/carrier/plugin-schedule-context.js';
import { DeclaredRuntimeContributions } from '../../../dist/domains/plugin/declared/declared-runtime-contributions.js';

test('declared schedules keep the static params and close entered work on timeout and revocation', async () => {
  const activeTasks = new Map();
  const contributions = new DeclaredRuntimeContributions({
    packages: {},
    configuration: {},
    taskRunner: {
      registerPostStart(task) {
        activeTasks.set(task.id, task);
      },
      unregister(taskId) {
        return activeTasks.delete(taskId);
      },
    },
  });
  const instanceId = 'scheduled-plugin-instance';
  const admission = {
    instance: { pluginInstanceId: instanceId, packageDigest: 'fixture' },
    packageRecord: {
      pluginId: 'fixture.schedule',
      manifest: {
        contributions: [
          {
            type: 'schedule',
            id: 'cleanup',
            schedule: { kind: 'interval', everyMs: 1000 },
            action: { method: 'scheduled.cleanup', params: { ownerUserId: 'untrusted-param', count: 2 } },
            policy: { overlap: 'skip', timeoutMs: 1000 },
          },
        ],
      },
    },
  };
  const outcomes = [];
  let enter;
  let entered = new Promise((resolve) => {
    enter = resolve;
  });
  await contributions.activate(admission, async (id, method, params, signal) => {
    assert.equal(id, instanceId);
    assert.equal(method, 'scheduled.cleanup');
    assert.deepEqual(params, { ownerUserId: 'untrusted-param', count: 2 });
    const scope = currentPluginScheduleContext(id);
    assert.equal(scope.signal, signal);
    assert.equal(scope.contributionId, 'cleanup');
    assert.equal(currentPluginScheduleContext('different'), undefined);
    assert.equal(currentPluginCallContext(id), undefined);
    enter();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    outcomes.push(scope.occurrenceId);
  });
  const task = activeTasks.values().next().value;
  const [{ signal: params, subjectKey }] = (await task.admission.gate()).workItems;
  const first = new AbortController();
  const rejected = assert.rejects(
    task.run.execute(params, subjectKey, { occurrenceId: 'run-one', signal: first.signal }),
    /execution timed out/,
  );
  await entered;
  first.abort(new Error('execution timed out'));
  await rejected;
  assert.equal(task.enabled(), true);

  entered = new Promise((resolve) => {
    enter = resolve;
  });
  const next = new AbortController();
  const revoked = assert.rejects(
    task.run.execute(params, subjectKey, { occurrenceId: 'run-two', signal: next.signal }),
    { name: 'AbortError' },
  );
  await entered;
  contributions.revokeActivationWork(instanceId);
  await revoked;
  assert.equal(next.signal.aborted, false);
  assert.equal(task.enabled(), false);
  await assert.rejects(task.run.execute(params, subjectKey, { occurrenceId: 'next', signal: next.signal }), {
    name: 'AbortError',
  });
  await contributions.deactivate(instanceId);
  assert.equal(activeTasks.size, 0);
  assert.deepEqual(outcomes, []);
});
