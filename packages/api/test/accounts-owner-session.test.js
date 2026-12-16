import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const { sessionAuthPlugin, sessionRoute } = await import('../dist/infrastructure/session-auth.js');
const { accountsRoutes } = await import('../dist/routes/accounts.js');

function sessionToken(response) {
  return response.headers['set-cookie']?.match(/cat_cafe_session=([^;]+)/)?.[1];
}

test('accounts requires an owner session but still accepts local header callers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'accounts-owner-session-'));
  const previous = {
    CAT_CAFE_GLOBAL_CONFIG_ROOT: process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT,
    HOME: process.env.HOME,
  };
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.HOME = root;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const app = Fastify();
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute);
  await app.register(accountsRoutes);
  try {
    const local = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { host: 'localhost:3103', origin: 'http://localhost:3103', 'x-forwarded-for': '127.0.0.1' },
    });
    assert.equal(local.statusCode, 200);
    const localRead = await app.inject({
      method: 'GET',
      url: '/api/accounts',
      headers: {
        host: 'localhost:3103',
        origin: 'http://localhost:3103',
        'x-forwarded-for': '127.0.0.1',
        cookie: `cat_cafe_session=${sessionToken(local)}`,
      },
    });
    assert.notEqual(localRead.statusCode, 401, localRead.body);
    assert.notEqual(localRead.statusCode, 403, localRead.body);

    const remote = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: '192.168.1.50',
    });
    assert.equal(remote.json().userId, 'unpaired-user');
    const remoteRead = await app.inject({
      method: 'GET',
      url: '/api/accounts',
      remoteAddress: '192.168.1.50',
      headers: { cookie: `cat_cafe_session=${sessionToken(remote)}` },
    });
    assert.equal(remoteRead.statusCode, 403, remoteRead.body);
    assert.equal(remoteRead.json().code, 'OWNER_SESSION_REQUIRED');

    const headerOnly = await app.inject({
      method: 'GET',
      url: '/api/accounts',
      headers: { 'x-cat-cafe-user': 'test-user' },
    });
    assert.notEqual(headerOnly.statusCode, 401, headerOnly.body);
    assert.notEqual(headerOnly.statusCode, 403, headerOnly.body);
  } finally {
    await app.close();
  }
});
