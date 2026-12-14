import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const { sessionAuthPlugin, sessionRoute } = await import('../dist/infrastructure/session-auth.js');
const { consoleThemePackageRoutes } = await import('../dist/routes/console-theme-packages.js');

function sessionToken(response) {
  return response.headers['set-cookie']?.match(/cat_cafe_session=([^;]+)/)?.[1];
}

test('console theme packages require an owner session but keep local header callers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'console-theme-owner-session-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const app = Fastify();
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute);
  await app.register(consoleThemePackageRoutes, {
    projectRoot: join(root, 'project'),
    builtinRoot: join(root, 'builtin'),
  });
  try {
    const local = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { host: 'localhost:3103', origin: 'http://localhost:3103', 'x-forwarded-for': '127.0.0.1' },
    });
    assert.equal(local.statusCode, 200);
    const localRead = await app.inject({
      method: 'GET',
      url: '/api/console-themes/packages',
      headers: {
        host: 'localhost:3103',
        origin: 'http://localhost:3103',
        'x-forwarded-for': '127.0.0.1',
        cookie: `cat_cafe_session=${sessionToken(local)}`,
      },
    });
    assert.equal(localRead.statusCode, 200, localRead.body);

    const remote = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: '192.168.1.50',
    });
    assert.equal(remote.json().userId, 'unpaired-user');
    const remoteRead = await app.inject({
      method: 'GET',
      url: '/api/console-themes/packages',
      remoteAddress: '192.168.1.50',
      headers: { cookie: `cat_cafe_session=${sessionToken(remote)}` },
    });
    assert.equal(remoteRead.statusCode, 403, remoteRead.body);
    assert.equal(remoteRead.json().code, 'OWNER_SESSION_REQUIRED');

    const headerOnly = await app.inject({
      method: 'GET',
      url: '/api/console-themes/packages',
      headers: { 'x-cat-cafe-user': 'test-user' },
    });
    assert.equal(headerOnly.statusCode, 200, headerOnly.body);
  } finally {
    await app.close();
  }
});
