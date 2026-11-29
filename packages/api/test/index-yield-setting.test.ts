import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { setupIndexYield } from '../src/index-yield-setup.js';
import { sessionAuthPlugin, sessionRoute } from '../src/infrastructure/session-auth.js';

test('the owner setting, effective history and restored worker share durable state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'index-yield-settings-'));
  const boot = async (id: string) => {
    const app = Fastify();
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute, { ownerUserId: 'trial-owner' });
    await setupIndexYield(app, dir, 'trial-owner', id);
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const token = session.cookies[0];
    const headers = { cookie: token.name + '=' + token.value, 'x-csrf-token': session.json().csrfToken };
    return { app, headers };
  };
  const path = '/api/config/index-yield';
  const { app, headers } = await boot('first');
  try {
    assert.equal(
      (await app.inject({ method: 'PUT', url: path, payload: { enabled: true, expectedRevision: 0 } })).statusCode,
      401,
    );
    const first = (await app.inject({ url: path, headers })).json();
    assert.equal(first.enabled, false);
    const on = await app.inject({
      method: 'PUT',
      url: path,
      headers,
      payload: { enabled: true, expectedRevision: first.revision },
    });
    assert.equal(on.statusCode, 200, on.body);
    assert.equal(on.json().enabled, true);
    const stale = await app.inject({
      method: 'PUT',
      url: path,
      headers,
      payload: { enabled: false, expectedRevision: first.revision },
    });
    assert.equal(stale.statusCode, 409);
    const history = await app.inject({ url: path + '/history', headers });
    assert.ok(
      history
        .json()
        .events.some((c: { event: string; actor: string }) => c.event === 'switch' && c.actor === 'owner-session'),
    );
  } finally {
    await app.close();
  }
  const second = await boot('second');
  try {
    const restored = (await second.app.inject({ url: path, headers: second.headers })).json();
    assert.equal(restored.enabled, true);
    assert.equal(restored.revision, 1);
    const off = await second.app.inject({
      method: 'PUT',
      url: path,
      headers: second.headers,
      payload: { enabled: false, expectedRevision: 1, reason: 'withdraw' },
    });
    assert.equal(off.json().enabled, false);
    const baseline = await second.app.inject({
      method: 'POST',
      url: path + '/trial',
      headers: second.headers,
      payload: { expectedRevision: 2 },
    });
    assert.equal(baseline.statusCode, 200, baseline.body);
    assert.equal(baseline.json().block, 0);
    assert.equal(baseline.json().enabled, false);
  } finally {
    await second.app.close();
  }
});
