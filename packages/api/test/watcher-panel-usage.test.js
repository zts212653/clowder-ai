import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watcherDailyRows } from '../dist/domains/concierge/watcher/watcher-daily.js';
import { memberWorld } from './helpers/watcher-member-world.js';

test('Panel persists provider-native observations once; final aggregate does not double the daily bill', async () => {
  const now = Date.now();
  const usage = { inputTokens: 100, outputTokens: 7, cacheReadTokens: 80 };
  const observation = { observationId: 'turn-1:1', observedAt: now, usage };
  const f = await memberWorld(() => [
    { type: 'agent_loop', usageObservation: observation },
    { type: 'agent_loop', usageObservation: observation },
    { type: 'agent_loop', usageObservation: { ...observation, observationId: 'turn-1:2' } },
    {
      type: 'done',
      metadata: {
        provider: 'openai',
        model: 'fixture',
        usage: { inputTokens: 200, outputTokens: 14, cacheReadTokens: 160, costUsd: 0.1, costEstimated: true },
        executionAccount: {
          accountRef: 'fixture-account',
          accountRevision: 'r1',
          authType: 'oauth',
          displayName: 'Fixture',
        },
      },
    },
  ]);
  const result = await f.run();
  assert.equal(result.status, 'quiet');
  const execution = await f.executions.get(result.invocationId);
  const [row] = watcherDailyRows([execution]);
  assert.equal(row.modelAttempts, 2);
  assert.equal(row.reportedUsageSamples, 2);
  assert.equal(row.inputTokens, 200);
  assert.equal(row.cacheReadTokens, 160);
  assert.equal(execution.watcherUsage.accountRef, 'fixture-account');
  assert.equal(execution.watcherUsage.costUsd, 0.1);
});

test('a failed Panel retains the already observed usage and is not a quiet success', async () => {
  const f = await memberWorld(() => [
    {
      type: 'agent_loop',
      usageObservation: {
        observationId: 'turn-failed:1',
        observedAt: Date.now(),
        usage: { inputTokens: 17, outputTokens: 3 },
      },
    },
    { type: 'error', error: 'fixture failure after a charged request' },
  ]);
  const result = await f.run();
  assert.equal(result.status, 'failed');
  const execution = await f.executions.get(result.invocationId);
  const [row] = watcherDailyRows([execution]);
  assert.equal(row.knownTotals.inputTokens, 17);
  assert.equal(row.inputTokens, null, 'an unsettled tail cannot certify the whole failed bill');
  assert.equal(row.cacheReadTokens, null, 'unreported cache is unknown');
  assert.equal(row.failed, 1);
});

test('Devin/AGY terminal totals are a labeled provider attempt, and missing counters stay unknown', async () => {
  for (const metadata of [
    { provider: 'anthropic', model: 'fixture', usage: { inputTokens: 55, outputTokens: 2, costUsd: 0.2 } },
    { provider: 'google', model: 'fixture', usage: { inputTokens: 44, outputTokens: 1 } },
    undefined,
  ]) {
    const f = await memberWorld(() => (metadata ? [{ type: 'done', metadata }] : []));
    const result = await f.run();
    const execution = await f.executions.get(result.invocationId);
    const [row] = watcherDailyRows([execution]);
    assert.equal(row.modelAttempts, 1);
    assert.equal(row.inputTokens, metadata?.usage.inputTokens ?? null);
    assert.equal(row.cacheReadTokens, null);
    if (metadata) assert.equal(Object.values(execution.watcherModelAttempts)[0].usage.basis, 'provider_attempt');
  }
});
