import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { library } from './client-library-home-fixture.js';

test('persisted library member is prepared before Host admission without ambient client bindings', async (t) => {
  let member;
  const h = await library(t, (_catId, ready) => {
    member = ready;
  });
  const stop = await h.activate();
  t.after(() => stop?.());
  const view = h.service.forInvocation();
  assert.equal(view.implementationSnapshot().clientId, 'acp');
  assert.deepEqual(view.contextCapability(), member.service.contextCapability());
  assert.deepEqual(view.freshnessCarrierCapability(), member.service.freshnessCarrierCapability());
  assert.equal(member.getMetrics().coldStartCount, 0);
  await stop();
  assert.equal(h.service.contextCapability?.(), undefined);
});

test('failed persisted-member preparation rolls back every client registration before activation returns', async (t) => {
  const h = await library(t, () => {
    throw new Error('home bootstrap unavailable');
  });
  await assert.rejects(h.activate(), /home bootstrap unavailable/);
  assert.equal(h.registry.has(h.ref), false);
  assert.equal(h.registry.has({ ...h.ref, contributionId: 'second' }), false);
  assert.equal(h.service.contextCapability?.(), undefined);
});

test('failed activation waits for a blocked preparation and retires the eventual success', async (t) => {
  const blocked = Promise.withResolvers();
  const starting = Promise.withResolvers();
  let prepared;
  const h = await library(
    t,
    async (catId, member) => {
      if (catId === 'fast-fail') throw new Error('fast bootstrap failure');
      starting.resolve();
      await blocked.promise;
      prepared = member;
    },
    { catIds: ['fast-fail', 'slow-success'] },
  );
  let settled = false;
  const activation = h.activate().finally(() => {
    settled = true;
  });
  void activation.catch(() => {});
  try {
    await starting.promise;
    await setImmediate();
    assert.equal(settled, false);
  } finally {
    blocked.resolve();
  }
  await assert.rejects(activation, /fast bootstrap failure/);
  assert.ok(prepared);
  await assert.rejects(prepared.service.captureInvocationOptions({}), { name: 'AbortError' });
  assert.equal(prepared.getMetrics().coldStartCount, 0);
  assert.equal(h.registry.has(h.ref), false);
  assert.equal(h.registry.has({ ...h.ref, contributionId: 'second' }), false);
});

test('deactivation disposes prepared ACP authority even before the first invocation', async (t) => {
  let member;
  const h = await library(t, (_catId, prepared) => {
    member = prepared;
  });
  const stop = await h.activate();
  await stop();
  await stop();
  await assert.rejects(member.service.captureInvocationOptions({}), { name: 'AbortError' });
  assert.equal(member.getMetrics().coldStartCount, 0);
  assert.equal(h.registry.has(h.ref), false);
});
