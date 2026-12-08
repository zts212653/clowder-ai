import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmProviderRetired } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';

test('provider retirement succeeds only after the process owner reports absent', async () => {
  const evidence = ['present', 'absent'];
  await confirmProviderRetired(
    {
      async close() {
        return { verdict: evidence.shift() };
      },
    },
    'fixture',
    2_000,
  );
  assert.deepEqual(evidence, []);
});

test('provider retirement fails closed when process owner evidence is unavailable', async () => {
  await assert.rejects(
    confirmProviderRetired({ close: () => new Promise(() => {}) }, 'fixture', 5),
    /provider Job exit is unconfirmed/,
  );
});

test('provider retirement times out while polling without leaving a rejection or another poll', async () => {
  let closeAttempts = 0;
  await assert.rejects(
    confirmProviderRetired({ close: async () => (++closeAttempts, { verdict: 'present' }) }, 'fixture', 5),
    /provider Job exit is unconfirmed/,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeAttempts, 1);
});
