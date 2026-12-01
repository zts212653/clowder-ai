import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observationCostFailure } from './f317-observation-costs.fixture.mjs';

// Host authority reads are keyed SQLite worker reads (#6447): the observation path no longer loads,
// parses or clones a whole Broker snapshot, so there are no queue/read/parse/clone costs to attribute.
// The failure outlet must say nothing about them rather than report a measured-looking zero.
test('actual observer and overlapping owner presence share the seal budget but retain caller evidence', async (t) => {
  const observation = await observationCostFailure(t, { overlap: true });
  assert.equal(observation.costs?.snapshot, undefined, 'keyed reads have no whole-snapshot cost to report');
  const seal = observation.costs?.seal;
  assert.ok(seal, 'per-consumer seal costs must survive the actual runtime failure outlet');
  assert.equal(seal.caller, 'observer');
  assert.equal(seal.consumerPeak, 2);
  assert.deepEqual(seal.callers, ['observer', 'presence']);
  assert.ok(seal.lstatCalls > 0 && seal.readdirCalls > 0);
  assert.ok(seal.ioPeak > 0 && seal.ioPeak <= 4);
  const state = observation.costs.state;
  assert.ok(state, 'the original observer failure must include its real Store/worker timing');
  // Renewal also has a Broker transaction; the nested inventory belongs to
  // the later authority transaction, not whichever Broker record came first.
  const inventory = state.transactions.find((tx) => tx.domain === 'inventory' && tx.parent !== undefined);
  const broker = state.transactions.find((tx) => tx.domain === 'broker' && tx.index === inventory?.parent);
  assert.ok(broker && inventory, 'nested inventory timing must name its enclosing Broker transaction');
  assert.ok(state.requests.some((request) => request.domain === 'broker'));
  assert.ok(state.requests.some((request) => request.domain === 'inventory'));
});

test('actual received and rejected publication clocks distinguish wall drift from elapsed work', async (t) => {
  const observation = await observationCostFailure(t, { clockJump: 37 });
  const clock = observation.costs?.clock;
  assert.ok(clock, 'paired clocks must survive the actual runtime failure outlet');
  assert.equal(clock.wallElapsedMs, 15_038);
  assert.equal(clock.monotonicElapsedMs, 15_001);
  assert.equal(clock.wallMinusMonotonicMs, 37);
  assert.equal(clock.capped, false);
  assert.equal(clock.published.wallMs - clock.received.wallMs, clock.wallElapsedMs);
  assert.equal(clock.published.monotonicMs - clock.received.monotonicMs, clock.monotonicElapsedMs);
});
