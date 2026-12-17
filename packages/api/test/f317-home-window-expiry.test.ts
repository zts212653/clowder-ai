import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HomeWindowCapabilities } from '../src/domains/concierge/live/host/home/home-window-capabilities.js';

test('an expired token never authorizes an action but the exact owner can release its old discovery entry', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const clients = new HomeWindowCapabilities();
  const lease = clients.register('owner', 'client', 'socket');
  now = lease.expiresAt;
  assert.equal(clients.owns('owner', 'client', lease.clientToken), false);
  assert.deepEqual(clients.connections('owner', 'client'), []);
  assert.equal(clients.unregister('foreign', 'client', lease.clientToken), false);
  assert.equal(clients.unregister('owner', 'client', 'forged'), false);
  assert.equal(clients.unregister('owner', 'client', lease.clientToken), true);
  assert.deepEqual(clients.connections('owner'), []);
});

test('a full window table evicts stale/LRU entries instead of rejecting a legitimate new client', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const clients = new HomeWindowCapabilities();
  const leases = [];
  for (let index = 0; index < 32; index++) {
    leases.push(clients.register('owner', `client-${index}`));
    now += 1_000;
  }
  const extra = clients.register('owner', 'new-client');
  assert.ok(extra.clientToken);
  assert.equal(clients.owns('owner', 'new-client', extra.clientToken), true);
  // Least-recently-seen live entries are evicted before the cap can reject the new window.
  assert.equal(clients.owns('owner', 'client-0', leases[0]!.clientToken), false);
});

test('reconnecting the same owner socket dedupes the old client id and releases disconnected entries', () => {
  const clients = new HomeWindowCapabilities((_owner, socket) => socket === 'live-socket');
  const first = clients.register('owner', 'tab-old', 'live-socket');
  const second = clients.register('owner', 'tab-new', 'live-socket');
  assert.equal(clients.owns('owner', 'tab-old', first.clientToken), false);
  assert.equal(clients.owns('owner', 'tab-new', second.clientToken), true);
  assert.deepEqual(clients.connections('owner'), ['live-socket']);

  for (let index = 0; index < 32; index++) clients.register('owner', `stale-${index}`, `stale-socket-${index}`);
  // Disconnected socket bindings are released, so one more legitimate window still registers.
  const live = clients.register('owner', 'live-tab', 'live-socket');
  assert.equal(clients.owns('owner', 'live-tab', live.clientToken), true);
});
