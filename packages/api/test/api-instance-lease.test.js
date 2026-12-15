import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

class FakeRedis {
  constructor() {
    this.store = new Map();
    this.expiries = new Map();
    this.failRenewalsRemaining = 0;
    this.failSetNxRemaining = 0;
  }

  _cleanup(key) {
    const expiresAt = this.expiries.get(key);
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this.store.delete(key);
      this.expiries.delete(key);
    }
  }

  async set(key, value, ...args) {
    this._cleanup(key);

    let nx = false;
    let ttlMs = null;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === 'NX') nx = true;
      if (arg === 'PX') ttlMs = Number(args[i + 1]);
    }

    if (nx && this.failSetNxRemaining > 0) {
      this.failSetNxRemaining -= 1;
      return null;
    }

    if (nx && this.store.has(key)) return null;

    this.store.set(key, value);
    if (ttlMs !== null) {
      this.expiries.set(key, Date.now() + ttlMs);
    } else {
      this.expiries.delete(key);
    }
    return 'OK';
  }

  async get(key) {
    this._cleanup(key);
    return this.store.get(key) ?? null;
  }

  async del(key) {
    this._cleanup(key);
    const existed = this.store.delete(key);
    this.expiries.delete(key);
    return existed ? 1 : 0;
  }

  async pttl(key) {
    this._cleanup(key);
    if (!this.store.has(key)) return -2;
    const expiresAt = this.expiries.get(key);
    if (expiresAt === undefined) return -1;
    return Math.max(0, expiresAt - Date.now());
  }

  async eval(script, _numKeys, key, ...args) {
    this._cleanup(key);

    if (script.includes('PEXPIRE')) {
      if (this.failRenewalsRemaining > 0) {
        this.failRenewalsRemaining -= 1;
        throw new Error('simulated renew failure');
      }
      const [expectedValue, ttlMs] = args;
      if (this.store.get(key) !== expectedValue) return 0;
      this.expiries.set(key, Date.now() + Number(ttlMs));
      return 1;
    }

    if (script.includes("redis.call('DEL'")) {
      const [expectedValue] = args;
      if (this.store.get(key) !== expectedValue) return 0;
      this.store.delete(key);
      this.expiries.delete(key);
      return 1;
    }

    if (script.includes("redis.call('SET'")) {
      const [expectedValue, nextValue, ttlMs] = args;
      if (this.store.get(key) !== expectedValue) return 0;
      this.store.set(key, nextValue);
      this.expiries.set(key, Date.now() + Number(ttlMs));
      return 1;
    }

    throw new Error(`Unsupported eval script: ${script}`);
  }

  failNextRenewals(count) {
    this.failRenewalsRemaining = count;
  }

  failNextSetNx(count) {
    this.failSetNxRemaining = count;
  }
}

let ApiInstanceLease;
let ApiInstanceLeaseError;
let API_INSTANCE_LEASE_KEY;
try {
  const mod = await import('../dist/services/ApiInstanceLease.js');
  ApiInstanceLease = mod.ApiInstanceLease;
  ApiInstanceLeaseError = mod.ApiInstanceLeaseError;
  API_INSTANCE_LEASE_KEY = mod.API_INSTANCE_LEASE_KEY;
} catch {
  // RED phase: module does not exist yet.
}

describe('ApiInstanceLease', () => {
  test('module can be imported', () => {
    assert.ok(ApiInstanceLease, 'ApiInstanceLease should be importable');
    assert.ok(ApiInstanceLeaseError, 'ApiInstanceLeaseError should be importable');
    assert.ok(API_INSTANCE_LEASE_KEY, 'API_INSTANCE_LEASE_KEY should be exported');
  });

  test('lease conflict exposes a structured error with the holder PID/start summary and no token', () => {
    const startedAt = Date.UTC(2026, 11, 15, 4, 0, 0);
    const error = new ApiInstanceLeaseError({
      version: 1,
      token: 'lease-token-that-must-not-leak',
      instanceId: 'runtime-holder',
      pid: 4242,
      hostname: 'desktop-host',
      apiPort: 3004,
      cwd: '/tmp/holder',
      startedAt,
      acquiredAt: startedAt + 10,
    });
    assert.equal(error.name, 'ApiInstanceLeaseError');
    assert.equal(error.code, 'API_INSTANCE_LEASE_HELD');
    assert.equal(error.pid, 4242);
    assert.equal(error.startedAt, startedAt);
    assert.equal(error.holder?.instanceId, 'runtime-holder');
    assert.equal(error.holder?.startedAtIso, '2026-12-15T04:00:00.000Z');
    assert.match(error.message, /API_INSTANCE_LEASE_HELD/);
    assert.match(error.message, /live API instance/);
    assert.match(error.message, /pid=4242/);
    assert.match(error.message, /startedAt=2026-12-15T04:00:00\.000Z/);
    assert.doesNotMatch(
      JSON.stringify({ message: error.message, holder: error.holder }),
      /lease-token-that-must-not-leak/,
    );

    const holderless = new ApiInstanceLeaseError();
    assert.equal(holderless.code, 'API_INSTANCE_LEASE_HELD');
    assert.equal(holderless.holder, undefined);
    assert.match(holderless.message, /refusing to start/);
  });

  test('rejects a second live API instance on the same Redis namespace', async () => {
    const redis = new FakeRedis();
    const livePids = new Set([1111, 2222]);

    const lease1 = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 100,
      heartbeatMs: 20,
      isPidAlive: (pid) => livePids.has(pid),
    });
    const first = await lease1.acquire();
    assert.equal(first.acquired, true);

    const lease2 = new ApiInstanceLease(redis, {
      instanceId: 'runtime-b',
      pid: 2222,
      hostname: 'same-host',
      apiPort: 3012,
      cwd: '/runtime-b',
      ttlMs: 100,
      heartbeatMs: 20,
      isPidAlive: (pid) => livePids.has(pid),
    });
    const second = await lease2.acquire();

    assert.equal(second.acquired, false);
    assert.equal(second.holder?.instanceId, 'runtime-a');
    assert.equal(second.holder?.apiPort, 3002);

    await lease1.release();
    await lease2.release();
  });

  test('steals a stale same-host lease when the recorded pid is dead', async () => {
    const redis = new FakeRedis();
    const staleHolder = {
      version: 1,
      token: 'stale-token',
      instanceId: 'dead-runtime',
      pid: 9999,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/dead-runtime',
      startedAt: Date.now() - 60_000,
      acquiredAt: Date.now() - 60_000,
    };
    await redis.set(API_INSTANCE_LEASE_KEY, JSON.stringify(staleHolder), 'PX', 5_000);

    const lease = new ApiInstanceLease(redis, {
      instanceId: 'new-runtime',
      pid: 1234,
      hostname: 'same-host',
      apiPort: 3012,
      cwd: '/new-runtime',
      ttlMs: 100,
      heartbeatMs: 20,
      isPidAlive: (pid) => pid !== 9999,
    });
    const acquired = await lease.acquire();

    assert.equal(acquired.acquired, true);
    const holder = JSON.parse(await redis.get(API_INSTANCE_LEASE_KEY));
    assert.equal(holder.instanceId, 'new-runtime');
    assert.equal(holder.pid, 1234);

    await lease.release();
  });

  test('heartbeats keep the lease alive until explicit release', async () => {
    const redis = new FakeRedis();
    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      // Give the heartbeat enough slack to survive full-gate scheduling jitter.
      ttlMs: 200,
      heartbeatMs: 20,
      isPidAlive: () => true,
    });

    const acquired = await lease.acquire();
    assert.equal(acquired.acquired, true);

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok((await redis.pttl(API_INSTANCE_LEASE_KEY)) > 0, 'heartbeat should keep lease TTL above zero');

    await lease.release();
    assert.equal(await redis.get(API_INSTANCE_LEASE_KEY), null);
  });

  test('tolerates transient renew failures within grace window (P1-B)', async () => {
    const redis = new FakeRedis();
    const invalidations = [];

    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 200,
      heartbeatMs: 5,
      maxRenewFailures: 3,
      isPidAlive: () => true,
      onLeaseInvalidated: (event) => invalidations.push(event),
    });

    await lease.acquire();

    // Fail only 2 renewals (below threshold of 3) — should NOT invalidate
    redis.failNextRenewals(2);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(invalidations.length, 0, 'should tolerate failures below maxRenewFailures');

    // Lease should still be alive after transient failures recover
    assert.ok((await redis.pttl(API_INSTANCE_LEASE_KEY)) > 0, 'lease should still be alive');

    await lease.release();
  });

  test('invalidates after consecutive renew failures exceed grace window (P1-B)', async () => {
    const redis = new FakeRedis();
    let primaryAlive = true;
    const invalidations = [];
    const livePids = new Set([2222]);

    const lease1 = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 200,
      heartbeatMs: 5,
      maxRenewFailures: 3,
      isPidAlive: (pid) => (pid === 1111 ? primaryAlive : livePids.has(pid)),
      onLeaseInvalidated: (event) => {
        invalidations.push(event);
        primaryAlive = false;
      },
    });

    const first = await lease1.acquire();
    assert.equal(first.acquired, true);

    // Fail many renewals — should invalidate after 3 consecutive failures
    redis.failNextRenewals(20);
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(invalidations.length, 1);
    assert.equal(invalidations[0].reason, 'renew_failed');
    assert.equal(primaryAlive, false);

    const lease2 = new ApiInstanceLease(redis, {
      instanceId: 'runtime-b',
      pid: 2222,
      hostname: 'same-host',
      apiPort: 3012,
      cwd: '/runtime-b',
      ttlMs: 200,
      heartbeatMs: 5,
      isPidAlive: (pid) => (pid === 1111 ? primaryAlive : livePids.has(pid)),
    });
    const second = await lease2.acquire();
    assert.equal(second.acquired, true);

    await lease1.release();
    await lease2.release();
  });

  test('retry acquisition path preserves lease invalidation callback', async () => {
    const redis = new FakeRedis();
    redis.failNextSetNx(1);

    const invalidations = [];
    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 200,
      heartbeatMs: 5,
      maxRenewFailures: 3,
      isPidAlive: () => true,
      onLeaseInvalidated: (event) => {
        invalidations.push(event);
      },
    });

    const acquired = await lease.acquire();
    assert.equal(acquired.acquired, true);

    redis.failNextRenewals(20);
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(invalidations.length, 1);
    assert.equal(invalidations[0].reason, 'renew_failed');

    await lease.release();
  });

  test('re-acquires lease after lid-close TTL expiry instead of dying (P1-A)', async () => {
    const redis = new FakeRedis();
    const invalidations = [];

    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 30,
      heartbeatMs: 5,
      isPidAlive: () => true,
      onLeaseInvalidated: (event) => invalidations.push(event),
    });

    await lease.acquire();

    // Simulate lid-close: TTL expires, key disappears, but nobody else grabs it
    redis.store.delete(API_INSTANCE_LEASE_KEY);
    redis.expiries.delete(API_INSTANCE_LEASE_KEY);

    // Wait for heartbeat to discover the lost lease and re-acquire
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Should NOT have invalidated — should have re-acquired
    assert.equal(invalidations.length, 0, 'should re-acquire instead of invalidating');
    // Key should exist again with our instance
    const raw = await redis.get(API_INSTANCE_LEASE_KEY);
    assert.ok(raw, 'lease key should exist after re-acquire');
    const holder = JSON.parse(raw);
    assert.equal(holder.instanceId, 'runtime-a');

    await lease.release();
  });

  test('invalidates when another instance holds the lease (true conflict, P1-A)', async () => {
    const redis = new FakeRedis();
    const invalidations = [];

    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 50,
      heartbeatMs: 5,
      isPidAlive: () => true,
      onLeaseInvalidated: (event) => invalidations.push(event),
    });

    await lease.acquire();

    // Another instance steals the lease while we were asleep
    const intruder = {
      version: 1,
      token: 'intruder-token',
      instanceId: 'runtime-b',
      pid: 2222,
      hostname: 'same-host',
      apiPort: 3012,
      cwd: '/runtime-b',
      startedAt: Date.now(),
      acquiredAt: Date.now(),
    };
    await redis.set(API_INSTANCE_LEASE_KEY, JSON.stringify(intruder), 'PX', 5_000);

    // Wait for heartbeat to discover and try re-acquire (should fail, key is held)
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Should have invalidated — someone else holds the key
    assert.equal(invalidations.length, 1);
    assert.equal(invalidations[0].reason, 'lease_lost');

    await lease.release();
  });

  test('single-flight guard prevents concurrent renewOnce from false lease_lost (P1 review fix)', async () => {
    const redis = new FakeRedis();
    const invalidations = [];

    // Slow eval: delay renew responses to force overlapping heartbeats
    const originalEval = redis.eval.bind(redis);
    let evalDelay = 0;
    redis.eval = async (script, ...args) => {
      if (evalDelay > 0 && script.includes('PEXPIRE')) {
        await new Promise((r) => setTimeout(r, evalDelay));
      }
      return originalEval(script, ...args);
    };

    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 200,
      heartbeatMs: 5,
      isPidAlive: () => true,
      onLeaseInvalidated: (event) => invalidations.push(event),
    });

    await lease.acquire();

    // Delete the key to simulate TTL expiry, then make eval slow
    // so multiple ticks pile up
    redis.store.delete(API_INSTANCE_LEASE_KEY);
    redis.expiries.delete(API_INSTANCE_LEASE_KEY);
    evalDelay = 20; // slow enough for 2-3 ticks to overlap

    // Wait for heartbeats to discover + re-acquire
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Key: should NOT have false-invalidated despite overlapping ticks
    assert.equal(invalidations.length, 0, 'single-flight must prevent concurrent false lease_lost');
    const raw = await redis.get(API_INSTANCE_LEASE_KEY);
    assert.ok(raw, 'lease should be re-acquired');

    await lease.release();
  });

  test('release is ownership-safe and does not delete another holder lease', async () => {
    const redis = new FakeRedis();
    const lease = new ApiInstanceLease(redis, {
      instanceId: 'runtime-a',
      pid: 1111,
      hostname: 'same-host',
      apiPort: 3002,
      cwd: '/runtime-a',
      ttlMs: 100,
      heartbeatMs: 20,
      isPidAlive: () => true,
    });
    const acquired = await lease.acquire();
    assert.equal(acquired.acquired, true);

    const otherHolder = {
      version: 1,
      token: 'other-token',
      instanceId: 'runtime-b',
      pid: 2222,
      hostname: 'same-host',
      apiPort: 3012,
      cwd: '/runtime-b',
      startedAt: Date.now(),
      acquiredAt: Date.now(),
    };
    await redis.set(API_INSTANCE_LEASE_KEY, JSON.stringify(otherHolder), 'PX', 100);

    await lease.release();

    const holder = JSON.parse(await redis.get(API_INSTANCE_LEASE_KEY));
    assert.equal(holder.instanceId, 'runtime-b');
  });
});
