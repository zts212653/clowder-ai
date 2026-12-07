import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LimbAccessPolicy } from '../dist/domains/limb/LimbAccessPolicy.js';
import {
  LimbAccessPolicyRedisKeys,
  MemoryLimbAccessPolicyPersistence,
  RedisLimbAccessPolicyPersistence,
} from '../dist/domains/limb/LimbAccessPolicyPersistence.js';

function makeFakeRedis() {
  const hashes = new Map();
  const calls = [];
  return {
    hashes,
    calls,
    async hvals(key) {
      calls.push(['hvals', key]);
      const h = hashes.get(key);
      return h ? [...h.values()] : [];
    },
    async hset(key, field, value) {
      calls.push(['hset', key, field, value]);
      if (!hashes.has(key)) hashes.set(key, new Map());
      hashes.get(key).set(field, value);
      return 1;
    },
    async hdel(key, field) {
      calls.push(['hdel', key, field]);
      const h = hashes.get(key);
      return h && h.delete(field) ? 1 : 0;
    },
  };
}

describe('LimbAccessPolicy', () => {
  it('getEffectiveAuth returns capability default when no policy set', () => {
    const policy = new LimbAccessPolicy();
    const cap = { cap: 'camera', commands: ['camera.snap'], authLevel: 'leased' };
    assert.equal(policy.getEffectiveAuth('opus', 'iphone-1', cap), 'leased');
  });

  it('getEffectiveAuth returns overridden authLevel from policy', async () => {
    const policy = new LimbAccessPolicy();
    await policy.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' });
    const cap = { cap: 'camera', commands: ['camera.snap'], authLevel: 'leased' };
    assert.equal(policy.getEffectiveAuth('opus', 'iphone-1', cap), 'free');
  });

  it('check returns null when no policy set', () => {
    const policy = new LimbAccessPolicy();
    assert.equal(policy.check('opus', 'iphone-1', 'camera'), null);
  });

  it('check returns authLevel when policy set', async () => {
    const policy = new LimbAccessPolicy();
    await policy.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'gated' });
    assert.equal(policy.check('opus', 'iphone-1', 'camera'), 'gated');
  });

  it('setPolicy overrides existing policy', async () => {
    const policy = new LimbAccessPolicy();
    await policy.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' });
    assert.equal(policy.check('opus', 'iphone-1', 'camera'), 'free');

    await policy.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'gated' });
    assert.equal(policy.check('opus', 'iphone-1', 'camera'), 'gated');
  });

  it('different cats have independent policies', async () => {
    const policy = new LimbAccessPolicy();
    await policy.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' });
    await policy.setPolicy({ catId: 'codex', nodeId: 'iphone-1', capability: 'camera', authLevel: 'gated' });

    assert.equal(policy.check('opus', 'iphone-1', 'camera'), 'free');
    assert.equal(policy.check('codex', 'iphone-1', 'camera'), 'gated');
  });

  it('persists overrides and removals across restore with MemoryLimbAccessPolicyPersistence', async () => {
    const persistence = new MemoryLimbAccessPolicyPersistence();
    const policy1 = await LimbAccessPolicy.restore(persistence);
    await policy1.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'free' });
    await policy1.setPolicy({ catId: 'codex', nodeId: 'mac-mini', capability: 'shell:exec', authLevel: 'gated' });

    // Simulated restart
    const policy2 = await LimbAccessPolicy.restore(persistence);
    assert.equal(policy2.check('opus', 'iphone-1', 'camera'), 'free');
    assert.equal(policy2.check('codex', 'mac-mini', 'shell:exec'), 'gated');
    assert.equal(policy2.listPolicies().length, 2);

    // Override + remove survive another restart
    await policy2.setPolicy({ catId: 'opus', nodeId: 'iphone-1', capability: 'camera', authLevel: 'leased' });
    assert.equal(await policy2.removePolicy('codex', 'mac-mini', 'shell:exec'), true);
    assert.equal(await policy2.removePolicy('codex', 'mac-mini', 'shell:exec'), false);

    const policy3 = await LimbAccessPolicy.restore(persistence);
    assert.equal(policy3.check('opus', 'iphone-1', 'camera'), 'leased');
    assert.equal(policy3.check('codex', 'mac-mini', 'shell:exec'), null);
    assert.equal(policy3.listPolicies().length, 1);
  });

  it('persists to Redis hash without TTL and restores across restarts', async () => {
    const redis = makeFakeRedis();
    const persistence = new RedisLimbAccessPolicyPersistence(redis);
    const policy1 = await LimbAccessPolicy.restore(persistence);

    // Also test colon-containing identifiers do not collide
    await policy1.setPolicy({ catId: 'a:b', nodeId: 'c', capability: 'cam', authLevel: 'free' });
    await policy1.setPolicy({ catId: 'a', nodeId: 'b:c', capability: 'cam', authLevel: 'gated' });

    const hsetCalls = redis.calls.filter(([cmd]) => cmd === 'hset');
    assert.equal(hsetCalls.length, 2);
    assert.equal(hsetCalls[0][1], LimbAccessPolicyRedisKeys.policies);

    const policy2 = await LimbAccessPolicy.restore(new RedisLimbAccessPolicyPersistence(redis));
    assert.equal(policy2.check('a:b', 'c', 'cam'), 'free');
    assert.equal(policy2.check('a', 'b:c', 'cam'), 'gated');
  });

  it('fails closed on corrupt Redis records during restore', async () => {
    const redis = makeFakeRedis();
    await redis.hset(LimbAccessPolicyRedisKeys.policies, 'bad-json', '{not-json');
    await assert.rejects(
      () => LimbAccessPolicy.restore(new RedisLimbAccessPolicyPersistence(redis)),
      /Corrupt limb access policy record/,
    );

    const redis2 = makeFakeRedis();
    await redis2.hset(
      LimbAccessPolicyRedisKeys.policies,
      'bad-level',
      JSON.stringify({ catId: 'opus', nodeId: 'n1', capability: 'cam', authLevel: 'root' }),
    );
    await assert.rejects(
      () => LimbAccessPolicy.restore(new RedisLimbAccessPolicyPersistence(redis2)),
      /Corrupt limb access policy record/,
    );
  });

  it('does not mutate in-memory state when persistence write fails', async () => {
    const failingPersistence = {
      async list() {
        return [];
      },
      async put() {
        throw new Error('redis down');
      },
      async remove() {
        throw new Error('redis down');
      },
    };
    const policy = await LimbAccessPolicy.restore(failingPersistence);
    await assert.rejects(
      () => policy.setPolicy({ catId: 'opus', nodeId: 'n1', capability: 'cam', authLevel: 'free' }),
      /redis down/,
    );
    assert.equal(policy.check('opus', 'n1', 'cam'), null);
  });
});
