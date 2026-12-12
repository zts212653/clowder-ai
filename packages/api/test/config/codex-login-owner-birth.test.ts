import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexLoginOwnerAlive } from '../../dist/config/codex-login-manager.js';

const attempt = (ownerPid: number) => ({ ownerPid, ownerStartedAt: 'unavailable' });

test('a dead login owner is rejected without spawning a birth-time probe', async () => {
  // 2^31-ish pid cannot exist on any supported platform, so the cheap liveness probe settles it.
  const started = performance.now();
  assert.equal(codexLoginOwnerAlive(attempt(2_147_483_600)), false);
  assert.equal(codexLoginOwnerAlive(attempt(2_147_483_600)), false);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `dead-owner rejection must be cheap, took ${elapsed.toFixed(1)}ms`);
});

test('the current process is recognised as a live login owner', () => {
  assert.equal(codexLoginOwnerAlive(attempt(process.pid)), true);
});
