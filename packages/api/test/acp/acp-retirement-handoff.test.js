import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AcpChildExitTimeout } from '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-child-shutdown.js';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';

test('cancelling an ACP admission preserves the preceding child exit fence for the next admission', async (t) => {
  const nativeExit = Promise.withResolvers();
  let started = 0;
  const pool = createAcpStdioLeases({
    lifetime: t.signal,
    idleTtlMs: 60_000,
    maxProcesses: 1,
    multiplex: false,
    createClient() {
      const first = ++started === 1;
      return {
        isAlive: true,
        isCwdIntact: true,
        initialize: async () => {},
        isSessionSafeForReuse: () => false,
        async close() {
          if (first) throw new AcpChildExitTimeout(nativeExit.promise);
        },
      };
    },
  });
  t.after(async () => {
    nativeExit.resolve();
    await pool.stop();
  });
  const first = await pool.acquire(undefined, t.signal);
  first.remember('unsafe');
  await assert.rejects(first.release(), AcpChildExitTimeout);

  const cancelled = new AbortController();
  const waiting = pool.acquire(undefined, cancelled.signal);
  await setImmediate();
  cancelled.abort();
  await assert.rejects(waiting, { name: 'AbortError' });

  const next = pool.acquire(undefined, t.signal);
  await setImmediate();
  assert.equal(started, 1);
  nativeExit.resolve();
  await (await next).release();
  assert.equal(started, 2);
});
