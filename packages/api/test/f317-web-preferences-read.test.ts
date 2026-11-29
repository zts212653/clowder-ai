import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebPreferencesFixture } from './helpers/f317-web-preferences-fixture.js';

test('Web preferences retain the saved member across reads and unrelated writes while ordinary routing stays effective', async (t) => {
  const f = await createWebPreferencesFixture();
  t.after(() => f.close());
  const login = await f.app.inject({ url: '/api/session' });
  assert.equal(login.statusCode, 200);
  assert.ok(login.headers['set-cookie']);
  const sessionCookie = String(login.headers['set-cookie']).split(';')[0];
  assert.ok(sessionCookie);
  const headers = { cookie: sessionCookie, origin: 'http://localhost:5102' };
  const url = '/api/concierge/config?view=preferences';
  const ordinary = await f.app.inject({ url: '/api/concierge/config', headers });
  assert.equal(ordinary.json().config.dutyCatProfileId, f.member.id);
  assert.equal((await f.config.getSaved(f.ownerId)).dutyCatProfileId, 'sonnet');

  const saved = await f.app.inject({ url, headers });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().config.dutyCatProfileId, 'sonnet');
  assert.deepEqual(saved.json().effectiveConfig, ordinary.json().config);
  assert.equal(saved.json().view, 'preferences');
  assert.equal(saved.headers['cache-control'], 'no-store');
  const unauthenticated = await f.app.inject({ url, headers: { origin: headers.origin } });
  assert.equal(unauthenticated.statusCode, 401);
  const spoofedBrowser = await f.app.inject({ url, headers: { origin: headers.origin, 'x-cat-cafe-user': f.ownerId } });
  assert.equal(spoofedBrowser.statusCode, 401);
  const otherUser = await f.app.inject({ url, headers: { 'x-cat-cafe-user': 'other-user' } });
  assert.notEqual(otherUser.json().config.dutyCatProfileId, 'sonnet');

  // Preferences follow the existing per-user Web identity boundary, not the plugin-local capability boundary.
  const proxied = { ...headers, 'x-forwarded-for': '203.0.113.10' };
  assert.equal((await f.app.inject({ url, headers: proxied })).statusCode, 200);
  assert.equal((await f.app.inject({ url: '/api/concierge/config?view=settings', headers: proxied })).statusCode, 403);
  const unrelated = await f.app.inject({
    method: 'PUT',
    url,
    headers: proxied,
    payload: { ballSize: 96, skin: 'xianxian-living' },
  });
  assert.equal(unrelated.statusCode, 200);
  assert.equal(unrelated.json().view, 'preferences');
  assert.equal(unrelated.json().config.dutyCatProfileId, 'sonnet');
  assert.equal(unrelated.json().effectiveConfig.dutyCatProfileId, f.member.id);
  assert.equal(unrelated.json().effectiveConfig.ballSize, 96);
  assert.equal(unrelated.json().config.skin, 'xianxian-living');
  assert.equal(unrelated.json().effectiveConfig.skin, 'xianxian-living');
  assert.equal((await f.config.getSaved(f.ownerId)).dutyCatProfileId, 'sonnet');
  assert.equal((await f.config.getSaved(f.ownerId)).ballSize, 96);
  const ordinaryWrite = await f.app.inject({
    method: 'PUT',
    url: '/api/concierge/config',
    headers,
    // The ordinary route only takes the owner's runtime choices; `muted` is a saved preference of the view above.
    payload: { householdReadsAllowed: false },
  });
  assert.equal(ordinaryWrite.json().config.dutyCatProfileId, f.member.id);
  assert.equal((await f.config.getSaved(f.ownerId)).dutyCatProfileId, 'sonnet');

  const selected = await f.app.inject({ method: 'PUT', url, headers, payload: { dutyCatProfileId: f.member.id } });
  assert.equal(selected.statusCode, 200);
  assert.equal(selected.json().config.dutyCatProfileId, f.member.id);
  assert.deepEqual(selected.json().effectiveConfig, selected.json().config);
  assert.equal((await f.config.getSaved(f.ownerId)).dutyCatProfileId, f.member.id);
  assert.equal((await f.app.inject({ url, headers })).json().config.dutyCatProfileId, f.member.id);
  const native = await f.app.inject({ url: '/api/concierge/config?view=settings', headers });
  assert.equal(native.json().selectedCompanionStatus, 'available');

  const lastSaved = await f.config.getSaved(f.ownerId);
  f.config.getSaved = async () => {
    throw new Error('saved source unavailable');
  };
  assert.equal((await f.app.inject({ url, headers })).statusCode, 503);
  Object.defineProperty(f.config, 'getSaved', { value: undefined });
  f.config.get = async () => ({ ...lastSaved });
  let writes = 0;
  f.config.patch = async () => {
    writes++;
  };
  const unsupported = await f.app.inject({ method: 'PUT', url, headers, payload: { ballSize: 90 } });
  assert.equal(unsupported.statusCode, 503);
  assert.equal(writes, 0, 'an older adapter cannot save a preference through an effective-only read');
});
