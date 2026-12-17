import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createModuleHostInvocation } from '../../../dist/domains/plugin/builtin-runtime/carriers/module-host-invocation.js';
import { scheduleTask } from '../../../dist/domains/plugin/declared/declared-schedule-task.js';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { loadExecutionDefinition } from '../../../dist/domains/plugin/execution-worker/module-loader.js';
import { createPluginNeutralHost } from '../../../dist/domains/plugin/host-surface/plugin-neutral-host.js';
import { createDetachedMemberRuns } from '../../../dist/domains/plugin/member-sessions/detached/detached-runs.js';

test('real declared Worker occurrence admits only current detached runs on exact visible thread and provider', async () => {
  const instance = 'fixture-detached-member';
  const pluginId = 'fixture.detached-member';
  const userId = 'fixture-owner';
  const digest = 'fixed-verified-package';
  const active = new AbortController();
  const allowed = { id: 'background-analysis', action: { method: 'work.review' } };
  const fixtureThreads = new Map([
    ['primary', { id: 'primary', createdBy: userId }],
    ['default', { id: 'default', createdBy: 'system' }],
    ['foreign', { id: 'foreign', createdBy: 'another-owner' }],
    ['special', { id: 'special', createdBy: userId, systemKind: 'managed' }],
  ]);
  const instanceRecord = {
    pluginId,
    packageDigest: digest,
    lifecycleState: 'installed',
    activationState: 'enabled',
    configReadiness: 'ready',
  };
  const packageRecord = { pluginId, packageDigest: digest, packageState: 'installed' };
  let instanceCurrent = instanceRecord;
  let providerIdentity = 'member:model-v1:legacy-account:session-binding';
  const calls = [];
  let enterCanceled;
  const inside = new Promise((resolve) => {
    enterCanceled = resolve;
  });
  const profile = {
    schedules: new Map([[allowed.id, allowed.action.method]]),
    async describe(catId) {
      return { modelLabel: catId, available: catId === 'chosen' };
    },
    resolve(owner, target, assertCurrent) {
      assert.equal(owner, userId);
      if (target.catId !== 'chosen') throw new Error('fixture native member unavailable');
      return {
        identity: providerIdentity,
        modelId: 'model-v1',
        async run(input, signal) {
          await assertCurrent();
          calls.push({ input, threadId: target.threadId });
          if (input.prompt === 'cancel') {
            enterCanceled();
            if (!signal.aborted) await once(signal, 'abort');
          }
          return {
            text: 'Synthetic provider result',
            success: true,
            modelId: 'served-model',
            sessionId: 'native-resume',
            usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
          };
        },
      };
    },
  };
  const host = await createPluginNeutralHost({
    pluginInstanceId: instance,
    packageDigest: digest,
    assertActivation: () => active.signal.throwIfAborted(),
    activationSignal: active.signal,
    inventory: {
      async readAuthority() {
        return { instance: instanceCurrent, packageRecord };
      },
    },
    memberRuns(pkg, assertCurrent) {
      assert.equal(pkg, packageRecord);
      return createDetachedMemberRuns({
        pluginInstanceId: instance,
        ownerUserId: userId,
        activation: active.signal,
        assertCurrent,
        threads: {
          async get(id) {
            return fixtureThreads.get(id) ?? null;
          },
        },
        profile,
      });
    },
  });
  const worker = new ModuleExecutionWorker('process');
  const entry =
    process.env.DETACHED_MEMBER_TEST_WORKER ??
    fileURLToPath(new URL('./fixtures/detached-member-worker.mjs', import.meta.url));
  const { lease, definition } = await loadExecutionDefinition(worker, instance, entry, {});
  try {
    const installed = await definition.start(lease.retain({ memberRuns: host.memberRuns }));
    const { invoke } = createModuleHostInvocation({
      runtime: { actions: (id) => (id === instance ? installed.actions : undefined) },
    });
    const params = {
      threadId: 'primary',
      catId: 'chosen',
      prompt: 'generate',
      instructions: 'read-only instructions',
      openingContext: 'locally resolved profile',
      sessionId: 'old-scope-session',
    };
    const schedule = async (
      value,
      controller = new AbortController(),
      id = allowed.id,
      method = allowed.action.method,
    ) => {
      let output;
      const task = scheduleTask(
        { instance: { pluginInstanceId: instance }, packageRecord },
        {
          id,
          action: { method },
          schedule: { kind: 'interval', everyMs: 60_000 },
          policy: { overlap: 'skip', timeoutMs: 1000 },
        },
        async (...args) => {
          output = await invoke(...args);
        },
        active.signal,
      );
      await task.run.execute(value, id, { occurrenceId: 'exact-occurrence', signal: controller.signal });
      return output;
    };
    await assert.rejects(
      invoke(instance, allowed.action.method, { ...params, schedule: { contributionId: allowed.id } }),
      /outside the authorized schedule/,
    );
    await assert.rejects(schedule(params, undefined, 'other-schedule'), /outside the authorized schedule/);
    await assert.rejects(schedule(params, undefined, allowed.id, 'work.other'), /outside the authorized schedule/);
    await assert.rejects(schedule({ ...params, threadId: 'foreign' }), /source is unavailable/);
    await assert.rejects(schedule({ ...params, threadId: 'special' }), /source is unavailable/);
    await assert.rejects(schedule({ ...params, catId: 'other' }), /native member unavailable/);
    await assert.rejects(
      schedule({ ...params, providerIdentity: 'stale-session-provider' }),
      /provider binding changed/,
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(await invoke(instance, 'work.describe', { catId: 'chosen' }), {
      modelLabel: 'chosen',
      available: true,
    });
    const result = await schedule(params);
    assert.deepEqual(result, {
      text: 'Synthetic provider result',
      success: true,
      modelId: 'served-model',
      sessionId: 'native-resume',
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
    });
    assert.deepEqual(calls[0], {
      input: {
        prompt: params.prompt,
        instructions: params.instructions,
        openingContext: params.openingContext,
        sessionId: params.sessionId,
      },
      threadId: 'primary',
    });
    assert.deepEqual(await schedule({ ...params, threadId: 'default' }), result);
    providerIdentity = 'member:model-v2:binding-current';
    await assert.rejects(
      schedule({ ...params, providerIdentity: 'member:model-v1:legacy-account:session-binding' }),
      /provider binding changed/,
    );
    const expired = new AbortController();
    const cancelRun = schedule({ ...params, prompt: 'cancel' }, expired);
    await inside;
    expired.abort();
    await assert.rejects(cancelRun, { name: 'AbortError' });
    instanceCurrent = { ...instanceRecord, activationState: 'disabled' };
    await assert.rejects(schedule(params), /capability is no longer current/);
    assert.equal(calls.length, 3);
    active.abort();
    await assert.rejects(schedule(params), { name: 'AbortError' });
  } finally {
    await lease.close();
  }
});
