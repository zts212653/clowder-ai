import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import { ConciergeThreadService } from '../dist/domains/concierge/ConciergeThreadService.js';
import { conciergeRoutes } from '../dist/routes/concierge.js';

test('application assist is independently off in the original owner settings', async () => {
  const store = new MemoryConciergeConfigStore();
  assert.equal((await store.get('fixture-owner')).appAssistEnabled, false);
});

test('explicit opt-in restores app assistance for an old muted owner without resetting their preferences', async () => {
  const store = new MemoryConciergeConfigStore();
  const owner = 'fixture-owner';
  const appKey = 'a'.repeat(64);
  const day = '2026-11-27';
  const allowedChanges = [];
  await store.put(owner, { ...(await store.get(owner)), enabled: false, muted: true });
  const dispose = await store.watchAppAssistPolicy(owner, (allowed) => allowedChanges.push(allowed));
  try {
    assert.equal(await store.claimAppAssistDay(owner, appKey, day), 'disabled');
    await store.patch(owner, { householdReadsAllowed: false });
    assert.equal(await store.claimAppAssistDay(owner, appKey, day), 'disabled');
    await store.patch(owner, { appAssistEnabled: true });
    assert.equal(await store.claimAppAssistDay(owner, appKey, day), 'claimed');
    const saved = await store.getSaved(owner);
    assert.equal(saved.enabled, false);
    assert.equal(saved.muted, true);
    assert.equal(saved.householdReadsAllowed, false);
    await store.patch(owner, { appAssistEnabled: false });
    assert.equal(await store.claimAppAssistDay(owner, 'b'.repeat(64), day), 'disabled');
    assert.deepEqual(allowedChanges, [false, true, false]);
  } finally {
    await dispose();
  }
});

test('the production settings route saves and reads the independent opt-in without changing media identity', async (t) => {
  const store = new MemoryConciergeConfigStore();
  const app = Fastify();
  t.after(() => app.close());
  const threadService = new ConciergeThreadService({ threadStore: new ThreadStore() });
  await app.register(conciergeRoutes, { conciergeConfigStore: store, conciergeThreadService: threadService });
  const original = await store.get('fixture-owner');
  for (const enabled of [true, false]) {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/concierge/config',
      headers: { 'x-cat-cafe-user': 'fixture-owner' },
      payload: { appAssistEnabled: enabled },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().config.appAssistEnabled, enabled);
    assert.equal(response.json().callStatus, 'unchanged');
    const saved = await store.get('fixture-owner');
    assert.equal(saved.appAssistEnabled, enabled);
    assert.deepEqual(saved.ballPosition, original.ballPosition);
    assert.equal(saved.householdReadsAllowed, original.householdReadsAllowed);
  }
  assert.equal((await store.get('fixture-other-owner')).appAssistEnabled, false);
  const invalid = await app.inject({
    method: 'PUT',
    url: '/api/concierge/config',
    headers: { 'x-cat-cafe-user': 'fixture-owner' },
    payload: { appAssistEnabled: 'true' },
  });
  assert.equal(invalid.statusCode, 400);
});
