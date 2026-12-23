// A cancelled turn on a retired single-flight carrier stays resumable by id.
//
// #1186 seals a session whose prompt ended before the provider confirmed termination, so the next
// turn built a new session and replayed history into it. A single-flight carrier is retired on that
// release, which leaves nothing live upstream: an agent that loads sessions by id can then resume
// the same session on the next carrier. Multiplexed carriers, non-cancel terminations, timeouts and
// agents without session loading keep the sealed rebuild.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';

function fixture(t, { multiplex = false, cancelled = true, loadsById = true, probe = true } = {}) {
  const clients = [];
  const pool = createAcpStdioLeases({
    createClient() {
      const child = {
        isAlive: true,
        isCwdIntact: true,
        initialize: async () => {},
        async close() {
          this.isAlive = false;
        },
        isSafeForSingleFlightReuse: true,
        // A cancelled session is never reused in place; only the next carrier may resume it.
        isSessionSafeForReuse: (id) => id !== 'saved',
        ...(probe && {
          isSessionResumableByLoad: (id) => id === 'saved' && cancelled && loadsById,
        }),
      };
      clients.push(child);
      return child;
    },
    lifetime: t.signal,
    idleTtlMs: 60_000,
    maxProcesses: 1,
    multiplex,
  });
  const acquire = (sessionId, signal = t.signal) => pool.acquire(sessionId, signal);
  t.after(() => pool.stop());
  return { acquire, clients };
}

test('a cancelled session stays resumable once its retired carrier could load it by id', async (t) => {
  const { acquire, clients } = fixture(t);
  const first = await acquire();
  first.remember('saved');
  assert.equal(await first.release(), true, 'the carrier that served the cancelled turn still retires');
  assert.equal(clients[0].isAlive, false);
  const next = await acquire('saved');
  assert.equal(next.resumeAvailable, true);
  assert.notEqual(next.client, first.client);
  await next.release();
});

test('a termination that is not an explicit cancel keeps the session sealed', async (t) => {
  const { acquire } = fixture(t, { cancelled: false });
  const first = await acquire();
  first.remember('saved');
  await first.release();
  const next = await acquire('saved');
  assert.equal(next.resumeAvailable, false);
  await next.release();
});

test('an agent without session loading keeps the sealed rebuild', async (t) => {
  const { acquire } = fixture(t, { loadsById: false });
  const first = await acquire();
  first.remember('saved');
  await first.release();
  const next = await acquire('saved');
  assert.equal(next.resumeAvailable, false);
  await next.release();
});

test('a carrier that does not report the probe keeps the sealed rebuild', async (t) => {
  const { acquire } = fixture(t, { probe: false });
  const first = await acquire();
  first.remember('saved');
  await first.release();
  const next = await acquire('saved');
  assert.equal(next.resumeAvailable, false);
  await next.release();
});

test('a multiplexed carrier keeps a cancelled session sealed', async (t) => {
  const { acquire } = fixture(t, { multiplex: true });
  const first = await acquire();
  first.remember('saved');
  await first.release();
  const next = await acquire('saved');
  assert.equal(next.resumeAvailable, false);
  await next.release();
});
