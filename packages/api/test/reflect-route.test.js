import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../dist/infrastructure/session-auth.js';
import { reflectRoutes } from '../../../../integrations/test/api/routes/reflect.mjs';

describe('POST /api/plugins/official.memory/reflect', () => {
  const ownerId = 'reflect-route-owner';
  const origin = 'http://localhost:3003';
  const savedOwner = process.env.DEFAULT_OWNER_USER_ID;
  before(() => {
    process.env.DEFAULT_OWNER_USER_ID = ownerId;
  });
  after(() => {
    if (savedOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = savedOwner;
  });

  async function setup(t, reflectMemory, sessionOwner = ownerId) {
    const app = Fastify();
    t.after(() => app.close());
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute, { ownerUserId: sessionOwner });
    await app.register(reflectRoutes, { reflectMemory });
    const session = await app.inject({ url: '/api/session', headers: { origin } });
    assert.equal(session.statusCode, 200, session.body);
    const headers = {
      origin,
      cookie: session.headers['set-cookie'].split(';')[0],
      'x-csrf-token': session.json().csrfToken,
    };
    return (query, selectedHeaders = headers) =>
      app.inject({
        method: 'POST',
        url: '/api/plugins/official.memory/reflect',
        headers: selectedHeaders,
        payload: { query },
      });
  }

  it('delegates the trimmed query with the owner from the signed session and returns the Worker DTO', async (t) => {
    const expected = { reflection: 'Owner reflection', degraded: false, dispositionMode: 'template_only' };
    const post = await setup(t, async (query, caller) => {
      assert.equal(query, 'What changed?');
      assert.deepEqual(caller, { userId: ownerId });
      return expected;
    });
    const response = await post('  What changed?  ');
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), expected);
  });

  it('rejects unsigned and foreign sessions before delegation', async (t) => {
    const post = await setup(t, () => assert.fail('untrusted reflect reached the provider'), 'foreign-session');
    const unsigned = await post('test', { origin, 'x-cat-cafe-user': ownerId });
    assert.equal(unsigned.statusCode, 401);
    const foreign = await post('test');
    assert.equal(foreign.statusCode, 403);
  });

  it('passes through Worker degradation and keeps the fallback for a transport failure', async (t) => {
    const unavailable = {
      reflection: '',
      degraded: true,
      degradeReason: 'reflection_service_error',
      dispositionMode: 'off',
    };
    const post = await setup(t, async () => unavailable);
    const response = await post('test');
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), unavailable);
    const failed = await setup(t, async () => {
      throw new Error('Reflection transport failed');
    });
    const failure = await failed('test');
    assert.equal(failure.statusCode, 200);
    assert.deepEqual(failure.json(), unavailable);
  });

  it('rejects a missing, empty or whitespace-only query', async (t) => {
    const post = await setup(t, () => assert.fail('invalid query reached the provider'));
    for (const query of [undefined, '', '   ']) {
      const response = await post(query);
      assert.equal(response.statusCode, 400, response.body);
    }
  });
});
