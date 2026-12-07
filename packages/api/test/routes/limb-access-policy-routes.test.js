/**
 * Regression tests for clowder-ai#331:
 * Verify owner-gated HTTP write/read/delete entry points for LimbAccessPolicy,
 * end-to-end effective auth override & restart recovery, and fault-isolated
 * startup recovery when Limb persistence is corrupted or unavailable.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { LimbAccessPolicy } from '../../dist/domains/limb/LimbAccessPolicy.js';
import {
  LimbAccessPolicyRedisKeys,
  RedisLimbAccessPolicyPersistence,
} from '../../dist/domains/limb/LimbAccessPolicyPersistence.js';
import { LimbPairingStore } from '../../dist/domains/limb/LimbPairingStore.js';
import { LimbRegistry } from '../../dist/domains/limb/LimbRegistry.js';
import { registerLimbNodeRoutes } from '../../dist/routes/limb-node-routes.js';

function makeFakeRedis() {
  const hashes = new Map();
  return {
    async hvals(key) {
      const hash = hashes.get(key);
      return hash ? [...hash.values()] : [];
    },
    async hset(key, field, value) {
      let hash = hashes.get(key);
      if (!hash) {
        hash = new Map();
        hashes.set(key, hash);
      }
      hash.set(field, value);
      return 1;
    },
    async hdel(key, field) {
      const hash = hashes.get(key);
      if (!hash) return 0;
      return hash.delete(field) ? 1 : 0;
    },
  };
}

function makeFakeNode(nodeId = 'iphone-1') {
  return {
    nodeId,
    displayName: 'Test Phone',
    platform: 'ios',
    status: 'online',
    capabilities: [{ cap: 'camera', commands: ['camera.snap'], authLevel: 'gated' }],
    async listTools() {
      return [];
    },
    async invoke() {
      return { success: true };
    },
    async healthCheck() {
      return true;
    },
  };
}

const LOCAL_OWNER_HEADERS = {
  host: 'localhost:3004',
  origin: 'http://localhost:3003',
  'x-test-session-user': 'owner-1',
};

const LOCAL_NON_OWNER_HEADERS = {
  host: 'localhost:3004',
  origin: 'http://localhost:3003',
  'x-test-session-user': 'stranger-2',
};

describe('Limb access policy owner-gated routes & fault-isolated recovery (clowder-ai#331)', () => {
  let prevOwner;
  let prevHost;
  let activeApp = null;

  afterEach(async () => {
    if (activeApp) {
      await activeApp.close();
      activeApp = null;
    }
    if (prevOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = prevOwner;
    if (prevHost === undefined) delete process.env.API_SERVER_HOST;
    else process.env.API_SERVER_HOST = prevHost;
  });

  async function bootServer(redis) {
    prevOwner = process.env.DEFAULT_OWNER_USER_ID;
    prevHost = process.env.API_SERVER_HOST;
    process.env.DEFAULT_OWNER_USER_ID = 'owner-1';
    process.env.API_SERVER_HOST = '127.0.0.1';

    const persistence = new RedisLimbAccessPolicyPersistence(redis);
    const errors = [];
    const { policy, degraded } = await LimbAccessPolicy.restoreIsolated(persistence, (err) => errors.push(err));
    const limbRegistry = new LimbRegistry();
    limbRegistry.setDeps({ accessPolicy: policy });
    await limbRegistry.register(makeFakeNode('iphone-1'));

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const uid = request.headers['x-test-session-user'];
      if (typeof uid === 'string') {
        request.sessionUserId = uid;
      }
    });
    registerLimbNodeRoutes(app, {
      limbRegistry,
      pairingStore: new LimbPairingStore(),
      accessPolicy: policy,
    });
    activeApp = app;
    return { app, limbRegistry, policy, degraded, errors };
  }

  it('enforces owner local access on PUT/GET/DELETE and persists overrides across restarts', async () => {
    const redis = makeFakeRedis();
    const boot1 = await bootServer(redis);
    assert.equal(boot1.degraded, false);
    assert.equal((await boot1.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, false);

    // Unauthenticated / non-owner / remote writes are rejected
    const unauthRes = await boot1.app.inject({
      method: 'PUT',
      url: '/api/limb/access-policies',
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:3004', origin: 'http://localhost:3003' },
      payload: { catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' },
    });
    assert.equal(unauthRes.statusCode, 401);

    const nonOwnerRes = await boot1.app.inject({
      method: 'PUT',
      url: '/api/limb/access-policies',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_NON_OWNER_HEADERS,
      payload: { catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' },
    });
    assert.equal(nonOwnerRes.statusCode, 403);

    const remoteRes = await boot1.app.inject({
      method: 'PUT',
      url: '/api/limb/access-policies',
      remoteAddress: '192.168.1.40',
      headers: LOCAL_OWNER_HEADERS,
      payload: { catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' },
    });
    assert.equal(remoteRes.statusCode, 403);
    assert.equal((await boot1.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, false);

    // Owner writes override through real HTTP route
    const putRes = await boot1.app.inject({
      method: 'PUT',
      url: '/api/limb/access-policies',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_OWNER_HEADERS,
      payload: { catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' },
    });
    assert.equal(putRes.statusCode, 200, putRes.payload);
    assert.equal((await boot1.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, true);

    await boot1.app.close();
    activeApp = null;

    // Simulate Host restart against the same Redis store
    const boot2 = await bootServer(redis);
    assert.equal(boot2.degraded, false);
    assert.equal((await boot2.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, true);

    const getRes = await boot2.app.inject({
      method: 'GET',
      url: '/api/limb/access-policies',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_OWNER_HEADERS,
    });
    assert.equal(getRes.statusCode, 200);
    assert.deepEqual(getRes.json().policies, [
      { catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' },
    ]);

    // Owner removes override and restart reflects removal
    const delRes = await boot2.app.inject({
      method: 'DELETE',
      url: '/api/limb/access-policies',
      remoteAddress: '127.0.0.1',
      headers: LOCAL_OWNER_HEADERS,
      payload: { catId: 'opus', nodeId: 'iphone-1', capability: 'camera' },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().removed, true);
    assert.equal((await boot2.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, false);

    await boot2.app.close();
    activeApp = null;

    const boot3 = await bootServer(redis);
    assert.equal((await boot3.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, false);
  });

  it('isolates corrupt Limb Redis records so Host startup still succeeds with fail-closed default auth', async () => {
    const redis = makeFakeRedis();
    await redis.hset(LimbAccessPolicyRedisKeys.policies, 'corrupt-entry', '{broken-json');

    const boot = await bootServer(redis);
    assert.equal(boot.degraded, true);
    assert.equal(boot.errors.length, 1);
    // Node default ('gated') remains enforced; no permission relaxation
    assert.equal((await boot.limbRegistry.invoke('iphone-1', 'camera.snap', {}, { catId: 'opus' })).success, false);
  });
});
