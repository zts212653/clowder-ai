import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAgentAdapterQuota } from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';

const quota = {
  source: 'native-command',
  observedAt: 1,
  windows: [{ id: 'weekly', label: 'Weekly', unit: 'ratio', used: 0.25 }],
};

function registerQuotaFixture(invoke) {
  const ref = { pluginId: 'local.quota-fixture', contributionId: 'quota-fixture' };
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'fixture-instance',
    packageDigest: 'fixture-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const declaration = {
    protocolVersion: 2,
    adapters: [
      {
        id: ref.contributionId,
        clientId: ref.contributionId,
        carriers: ['cli'],
        operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'quota'],
      },
    ],
  };
  const activation = new AbortController();
  const packageRecord = {
    pluginId: ref.pluginId,
    packageDigest: instance.packageDigest,
    packageState: 'installed',
    version: '1.0.0',
    provenance: { kind: 'local-archive' },
  };
  const admission = { instance, packageRecord };
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    { agentAdapterV2: () => declaration, operationActivationSignal: () => activation.signal, invoke },
  );
  access.registerSession(admission, new SessionImplementationRegistry());
  return (options) => access.quota(ref, options);
}

test('registered quota reads can use a 20-second probe but are cancelled at 22 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started = Promise.withResolvers();
  let complete = Promise.withResolvers();
  const read = registerQuotaFixture((_id, action, _params, { signal }) => {
    assert.equal(action, 'quota-fixture.quota');
    started.resolve(signal);
    return complete.promise;
  });

  const first = read();
  const signal = await started.promise;
  t.mock.timers.tick(20_000);
  complete.resolve(quota);
  assert.deepEqual((await first).observation, quota);
  assert.equal(signal.aborted, false);

  started = Promise.withResolvers();
  complete = Promise.withResolvers();
  const pending = read();
  const rejected = assert.rejects(pending, { name: 'TimeoutError' });
  const overdue = await started.promise;
  t.mock.timers.tick(21_999);
  assert.equal(overdue.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(overdue.aborted, true);
});

test('quota observations preserve existing 200-character provider labels', () => {
  const longLabel = 'L'.repeat(200);
  const observation = { ...quota, windows: [{ ...quota.windows[0], label: longLabel }] };
  assert.deepEqual(parseAgentAdapterQuota(observation), { success: true, data: observation });
  assert.equal(
    parseAgentAdapterQuota({ ...quota, windows: [{ ...quota.windows[0], label: `${longLabel}L` }] }).success,
    false,
  );
});

test('quota contract can represent an exact model, sparse status and Unix-second windows without inventing usage', () => {
  const observation = {
    source: 'native-command',
    observedAt: 1,
    model: 'm'.repeat(200),
    windowsById: {
      five_hour: { used: 0, resetsAtEpochSeconds: 1794870000.0001 },
      seven_day: { status: 'allowed_warning' },
      future_window: {},
    },
  };
  assert.deepEqual(parseAgentAdapterQuota(observation), { success: true, data: observation });
  assert.equal(parseAgentAdapterQuota({ ...observation, model: 'm'.repeat(201) }).success, false);
  assert.equal(parseAgentAdapterQuota({ ...observation, windowsById: {} }).success, false);
  assert.equal(parseAgentAdapterQuota({ ...observation, windows: quota.windows }).success, false);
});

test('an explicit Host quota budget permits the 45-second capture and expires at 47 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started = Promise.withResolvers();
  let complete = Promise.withResolvers();
  const read = registerQuotaFixture((_id, _action, _params, { signal }) => {
    started.resolve(signal);
    return complete.promise;
  });

  const first = read({ quotaTimeoutMs: 47_000 });
  const settled = Promise.allSettled([first]);
  const signal = await started.promise;
  t.mock.timers.tick(45_000);
  assert.equal(signal.aborted, false);
  complete.resolve(quota);
  assert.deepEqual((await first).observation, quota);
  await settled;

  started = Promise.withResolvers();
  complete = Promise.withResolvers();
  const pending = read({ quotaTimeoutMs: 47_000 });
  const rejected = assert.rejects(pending, { name: 'TimeoutError' });
  const overdue = await started.promise;
  t.mock.timers.tick(46_999);
  assert.equal(overdue.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(overdue.aborted, true);
});
