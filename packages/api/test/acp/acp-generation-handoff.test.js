import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';

for (const mode of ['idle', 'active', 'unconfirmed']) {
  test('configured ACP replacement waits for actual writer exit (' + mode + ')', async () => {
    const closable = Promise.withResolvers();
    const exit = Promise.withResolvers();
    let nextStarted = false;
    const pool = (close, onStart = () => {}) =>
      createAcpStdioLeases({
        lifetime: new AbortController().signal,
        maxProcesses: 1,
        idleTtlMs: 60_000,
        multiplex: true,
        createClient() {
          onStart();
          return {
            initialize: async () => {},
            close,
            isSessionSafeForReuse: () => true,
            isAlive: true,
            isCwdIntact: true,
          };
        },
      });
    const first = pool(async () => {
      closable.resolve();
      await exit.promise;
      if (mode === 'unconfirmed') throw new Error('writer exit unconfirmed');
    });
    const acquire = (generation) => generation.acquire(undefined, new AbortController().signal);
    const owned = await acquire(first);
    owned.remember('first-session');
    if (mode !== 'active') await owned.release();

    const next = pool(
      async () => {},
      () => {
        nextStarted = true;
      },
    );
    const replacement = first.retireWhenIdle().then(() => acquire(next));
    void replacement.catch(() => {});
    await assert.rejects(acquire(first), /carrier is retiring/);
    if (mode === 'active') {
      await setImmediate();
      assert.equal(first.getMetrics().activeLeaseCount, 1);
      assert.equal(nextStarted, false);
      void owned.release();
    }
    await closable.promise;
    await setImmediate();
    assert.equal(nextStarted, false, 'requesting close does not establish physical exit');
    exit.resolve();
    if (mode === 'unconfirmed') {
      await assert.rejects(replacement, /writer exit unconfirmed/);
      assert.equal(nextStarted, false);
      return;
    }
    const successor = await replacement;
    assert.equal(nextStarted, true);
    await successor.release();
    await next.stop();
  });
}
