/**
 * F156 Phase D-1: HTTP Session Authentication
 *
 * P1-1 fix: session plugin only validates existing cookies, never auto-mints.
 * Session establishment happens exclusively via GET /api/session.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const { SessionStore: LocalSessionStore } = await import('../../dist/infrastructure/session-auth.js');
const { sessionAuthPlugin, sessionRoute } = await import('../../dist/infrastructure/session-auth.js');
const { resolveDirectLocalAuthorizationUserId } = await import('../../dist/utils/request-identity.js');

describe('F156 D-1: LocalSessionStore', () => {
  it('create returns a token and stores userId', () => {
    const store = new LocalSessionStore();
    const token = store.create('alice');
    assert.ok(typeof token === 'string');
    assert.ok(token.length >= 32, 'token must be at least 32 chars');
    assert.equal(store.validate(token), 'alice');
    const record = store.resolve(token);
    assert.equal(record.userId, 'alice');
    assert.match(record.csrfToken, /^[A-Za-z0-9_-]{32,}$/);
    assert.match(record.bindingId, /^[A-Za-z0-9_-]{32,}$/);
  });

  it('validate returns null for unknown token', () => {
    const store = new LocalSessionStore();
    assert.equal(store.validate('bogus'), null);
  });

  it('validate returns null for empty string', () => {
    const store = new LocalSessionStore();
    assert.equal(store.validate(''), null);
  });
});

describe('F156 D-1: Session Auth Plugin — no auto-mint', () => {
  let app;

  before(async () => {
    app = Fastify();
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute);
    app.get('/api/test', async (request) => ({
      sessionUserId: request.sessionUserId ?? null,
    }));
    await app.ready();
  });

  after(async () => {
    if (app) await app.close();
  });

  it('request without cookie gets NO sessionUserId (trust boundary)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/test' });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.sessionUserId, null, 'anonymous request must not auto-get identity');
    assert.ok(!res.headers['set-cookie'], 'must NOT auto-issue cookie on business route');
  });

  it('invalid cookie gets NO sessionUserId', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/test',
      headers: { cookie: 'cat_cafe_session=invalid-garbage' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.sessionUserId, null, 'invalid cookie must not produce identity');
  });
});

describe('F156 D-1: SessionStore eviction', () => {
  it('evicts oldest token when capacity is exceeded', () => {
    const store = new LocalSessionStore({ maxSessions: 3 });
    const t1 = store.create('user-1');
    const t2 = store.create('user-2');
    const t3 = store.create('user-3');
    assert.equal(store.validate(t1), 'user-1');

    const t4 = store.create('user-4');
    assert.equal(store.validate(t1), null, 'oldest token should be evicted');
    assert.equal(store.validate(t2), 'user-2');
    assert.equal(store.validate(t3), 'user-3');
    assert.equal(store.validate(t4), 'user-4');
  });
});

describe('F156 D-1: GET /api/session — session establishment', () => {
  let app;

  before(async () => {
    app = Fastify();
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute);
    app.get('/api/test', async (request) => ({
      sessionUserId: request.sessionUserId ?? null,
    }));
    await app.ready();
  });

  after(async () => {
    if (app) await app.close();
  });

  it('creates session and sets HttpOnly/SameSite=Strict cookie', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/session' });
    assert.equal(res.statusCode, 200);
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'must set cookie on session establishment');
    assert.ok(setCookie.includes('cat_cafe_session='), 'cookie name');
    assert.ok(setCookie.includes('HttpOnly'), 'must be HttpOnly');
    assert.ok(setCookie.includes('SameSite=Strict'), 'must be SameSite=Strict');
    assert.ok(setCookie.includes('Path=/'), 'must have Path=/');
    const body = JSON.parse(res.body);
    assert.equal(body.userId, 'default-user');
    assert.match(body.csrfToken, /^[A-Za-z0-9_-]{32,}$/);
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  it('sets Secure flag when request has X-Forwarded-Proto: https', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(res.statusCode, 200);
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'must set cookie');
    assert.ok(setCookie.includes('Secure'), 'must have Secure flag behind HTTPS proxy');
  });

  it('sets Secure flag for chained proxy header "https, http"', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { 'x-forwarded-proto': 'https, http' },
    });
    assert.equal(res.statusCode, 200);
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'must set cookie');
    assert.ok(setCookie.includes('Secure'), 'chained proxy starting with https must set Secure');
  });

  it('handles array-valued X-Forwarded-Proto without crashing', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { 'x-forwarded-proto': ['https', 'http'] },
    });
    assert.equal(res.statusCode, 200);
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'must set cookie');
    assert.ok(setCookie.includes('Secure'), 'array starting with https must set Secure');
  });

  it('omits Secure flag on plain HTTP localhost (dev mode)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/session' });
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'must set cookie');
    assert.ok(!setCookie.includes('Secure'), 'must NOT have Secure on plain HTTP');
  });

  it('subsequent request with established cookie gets sessionUserId', async () => {
    const pair = await app.inject({ method: 'GET', url: '/api/session' });
    const cookieHeader = pair.headers['set-cookie'];
    const token = cookieHeader.match(/cat_cafe_session=([^;]+)/)?.[1];
    assert.ok(token);

    const res = await app.inject({
      method: 'GET',
      url: '/api/test',
      headers: { cookie: `cat_cafe_session=${token}` },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.sessionUserId, 'default-user');
  });

  it('returns existing session if cookie already valid', async () => {
    const pair = await app.inject({ method: 'GET', url: '/api/session' });
    const token = pair.headers['set-cookie'].match(/cat_cafe_session=([^;]+)/)?.[1];

    const res = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: `cat_cafe_session=${token}` },
    });
    assert.equal(res.statusCode, 200);
    assert.ok(!res.headers['set-cookie'], 'should not re-issue cookie for valid session');
    const body = JSON.parse(res.body);
    assert.equal(body.userId, 'default-user');
    assert.match(body.csrfToken, /^[A-Za-z0-9_-]{32,}$/);
  });

  it('issues the configured private owner identity into the browser session', async () => {
    const configuredApp = Fastify();
    await configuredApp.register(cookie);
    await configuredApp.register(sessionAuthPlugin);
    await configuredApp.register(sessionRoute, { ownerUserId: 'private-owner' });
    configuredApp.get('/api/test-owner', async (request) => ({
      sessionUserId: request.sessionUserId ?? null,
    }));
    await configuredApp.ready();

    try {
      const pair = await configuredApp.inject({ method: 'GET', url: '/api/session' });
      assert.equal(pair.statusCode, 200);
      assert.equal(pair.json().userId, 'private-owner');
      const token = pair.headers['set-cookie'].match(/cat_cafe_session=([^;]+)/)?.[1];
      assert.ok(token);

      const authenticated = await configuredApp.inject({
        method: 'GET',
        url: '/api/test-owner',
        headers: { cookie: `cat_cafe_session=${token}` },
      });
      assert.equal(authenticated.json().sessionUserId, 'private-owner');
    } finally {
      await configuredApp.close();
    }
  });

  it('does not mint the configured owner identity for remote or proxied bootstrap callers', async () => {
    const configuredApp = Fastify();
    await configuredApp.register(cookie);
    await configuredApp.register(sessionAuthPlugin);
    await configuredApp.register(sessionRoute, { ownerUserId: 'private-owner' });
    configuredApp.get('/api/test-owner', async (request) => ({
      sessionUserId: request.sessionUserId ?? null,
    }));
    await configuredApp.ready();

    try {
      for (const request of [{ remoteAddress: '192.168.1.50' }, { headers: { 'x-forwarded-for': '192.168.1.50' } }]) {
        const pair = await configuredApp.inject({ method: 'GET', url: '/api/session', ...request });
        assert.equal(pair.statusCode, 200);
        assert.equal(pair.json().userId, 'default-user');
        const token = pair.headers['set-cookie'].match(/cat_cafe_session=([^;]+)/)?.[1];
        assert.ok(token);

        const authenticated = await configuredApp.inject({
          method: 'GET',
          url: '/api/test-owner',
          ...request,
          headers: {
            ...(request.headers ?? {}),
            cookie: `cat_cafe_session=${token}`,
          },
        });
        assert.equal(authenticated.json().sessionUserId, 'default-user');
      }
    } finally {
      await configuredApp.close();
    }
  });

  it('keeps remote bootstrap non-privileged when the owner uses the default identity', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: '192.168.1.50',
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().userId, 'unpaired-user');
    assert.notEqual(res.json().userId, 'default-user');
  });

  it('mints a local-owner session behind the local page-server proxy', async () => {
    const configuredApp = Fastify();
    await configuredApp.register(cookie);
    await configuredApp.register(sessionAuthPlugin);
    await configuredApp.register(sessionRoute, { ownerUserId: 'private-owner' });
    configuredApp.get('/api/owner-probe', async (request) => ({
      sessionIsLocalOwner: request.sessionIsLocalOwner === true,
      strictUser: resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true }),
    }));
    await configuredApp.ready();

    try {
      const proxyHeaders = {
        host: 'localhost:3103',
        origin: 'http://localhost:3103',
        'x-forwarded-for': '127.0.0.1',
        'x-forwarded-host': 'localhost:3103',
        'x-forwarded-proto': 'http',
      };
      const pair = await configuredApp.inject({ method: 'GET', url: '/api/session', headers: proxyHeaders });
      assert.equal(pair.statusCode, 200);
      assert.equal(pair.json().userId, 'private-owner');
      const token = pair.headers['set-cookie'].match(/cat_cafe_session=([^;]+)/)?.[1];
      assert.ok(token);

      const probe = await configuredApp.inject({
        method: 'GET',
        url: '/api/owner-probe',
        headers: { ...proxyHeaders, cookie: `cat_cafe_session=${token}` },
      });
      assert.equal(probe.statusCode, 200, probe.body);
      assert.equal(probe.json().sessionIsLocalOwner, true);
      assert.equal(probe.json().strictUser, 'private-owner');

      // A loopback proxy forwarding a remote client still does not become the local owner.
      const remoteHeaders = { ...proxyHeaders, 'x-forwarded-for': '192.168.1.50' };
      const remotePair = await configuredApp.inject({ method: 'GET', url: '/api/session', headers: remoteHeaders });
      assert.equal(remotePair.json().userId, 'default-user');
      const remoteToken = remotePair.headers['set-cookie'].match(/cat_cafe_session=([^;]+)/)?.[1];
      const remoteProbe = await configuredApp.inject({
        method: 'GET',
        url: '/api/owner-probe',
        headers: { ...remoteHeaders, cookie: `cat_cafe_session=${remoteToken}` },
      });
      assert.equal(remoteProbe.json().sessionIsLocalOwner, false);
      assert.equal(remoteProbe.json().strictUser, null);
    } finally {
      await configuredApp.close();
    }
  });
});
