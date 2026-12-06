import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNativeRealtimeCompanionDeployment } from '../dist/domains/cats/services/agents/providers/CodexRealtimeFeatureConfig.js';
import { createHarness, sessionOptions } from './helpers/codex-host-pool-harness.js';

test('Realtime attachment reuses the active session writer without weakening ordinary lease exclusion', async () => {
  const { pool, hosts } = createHarness({ idleTtlMs: 60_000 });
  try {
    const activeTurn = await pool.createSession(
      sessionOptions({ invocationId: 'turn-active', sessionId: 'native-thread-1' }),
    );
    activeTurn.rememberSession('native-thread-1');

    const companion = await pool.createSessionAttachment(
      sessionOptions({ invocationId: 'realtime-companion', sessionId: 'native-thread-1' }),
    );

    assert.equal(hosts.length, 1, 'Realtime must not spawn a competing writer process');
    assert.equal(hosts[0].connections.length, 2, 'the same host receives an isolated companion websocket');
    assert.equal(companion.reusedSessionHost, true);
    assert.equal(pool.getMetrics().activeLeaseCount, 1, 'an attachment is not a second writer lease');
    await assert.rejects(
      pool.createSessionAttachment(
        sessionOptions({ invocationId: 'realtime-duplicate', sessionId: 'native-thread-1' }),
      ),
      /already has an active host attachment/,
    );
    await assert.rejects(
      pool.createSession(sessionOptions({ invocationId: 'turn-duplicate', sessionId: 'native-thread-1' })),
      /already has an active host lease/,
    );

    await activeTurn.close();
    assert.equal(pool.getMetrics().warmHostCount, 0, 'the companion must pin the host after the turn ends');
    assert.equal(hosts[0].closeCalls, 0);

    const nextTurn = await pool.createSession(
      sessionOptions({ invocationId: 'turn-next', sessionId: 'native-thread-1' }),
    );
    assert.equal(hosts.length, 1, 'normal turns must return to the companion-owned writer host');
    assert.equal(nextTurn.reusedSessionHost, true);
    await nextTurn.close();
    assert.equal(pool.getMetrics().warmHostCount, 0, 'the live companion still pins the writer host');

    await companion.close();
    assert.equal(pool.getMetrics().warmHostCount, 1, 'the host becomes warm only after both users release it');
  } finally {
    await pool.closeAll();
  }
});

test('a cold Realtime attachment becomes the sole session owner without taking a writer lease', async () => {
  const { pool, hosts } = createHarness({ idleTtlMs: 60_000 });
  try {
    const companion = await pool.createSessionAttachment(
      sessionOptions({ invocationId: 'realtime-cold', sessionId: 'native-thread-cold' }),
    );
    assert.equal(hosts.length, 1);
    assert.equal(pool.getMetrics().activeLeaseCount, 0);
    assert.equal(companion.reusedSessionHost, false);

    const turn = await pool.createSession(
      sessionOptions({ invocationId: 'turn-after-cold', sessionId: 'native-thread-cold' }),
    );
    assert.equal(hosts.length, 1);
    assert.equal(turn.reusedSessionHost, true);
    await turn.close();
    await companion.close();
  } finally {
    await pool.closeAll();
  }
});

test('a warm session host stays pinned beyond idle TTL while Realtime is attached', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pool, hosts } = createHarness({ idleTtlMs: 10 });
  try {
    const seed = await pool.createSession(sessionOptions({ sessionId: 'native-thread-warm' }));
    seed.rememberSession('native-thread-warm');
    await seed.close();
    assert.equal(pool.getMetrics().warmHostCount, 1);
    t.mock.timers.tick(9);
    assert.equal(hosts[0].closeCalls, 0, 'the warm host has not reached its idle deadline');
    const companion = await pool.createSessionAttachment(
      sessionOptions({ invocationId: 'realtime-warm', sessionId: 'native-thread-warm' }),
    );
    assert.equal(companion.reusedSessionHost, true, 'the attachment must pin the original warm host');
    t.mock.timers.tick(30);
    assert.equal(hosts[0].closeCalls, 0, 'the prior idle timer must be cancelled by the attachment');
    assert.equal(pool.getMetrics().warmHostCount, 0);
    await companion.close();
    t.mock.timers.tick(10);
    assert.equal(hosts[0].closeCalls, 1, 'the released host must expire after its idle TTL');
  } finally {
    await pool.closeAll();
  }
});

test('an attachment cannot migrate an active session across launch contracts', async () => {
  const { pool, hosts } = createHarness();
  try {
    const active = await pool.createSession(
      sessionOptions({ invocationId: 'turn-active', sessionId: 'native-thread-1' }),
    );
    active.rememberSession('native-thread-1');

    const attaching = pool.createSessionAttachment(
      sessionOptions({
        invocationId: 'realtime-mismatch',
        sessionId: 'native-thread-1',
        cwd: '/workspace/different-project',
      }),
    );
    await assert.rejects(attaching, /launch contract mismatch/);
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].closeCalls, 0, 'the active writer must remain untouched');
    await active.close();
  } finally {
    await pool.closeAll();
  }
});

test('a normal turn cannot retire a differently configured host while its attachment is active', async () => {
  const { pool, hosts } = createHarness();
  try {
    const companion = await pool.createSessionAttachment(
      sessionOptions({ invocationId: 'realtime-owner', sessionId: 'native-thread-1' }),
    );
    await assert.rejects(
      pool.createSession(
        sessionOptions({
          invocationId: 'turn-mismatch',
          sessionId: 'native-thread-1',
          cwd: '/workspace/different-project',
        }),
      ),
      /attachment launch contract mismatch/,
    );
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].closeCalls, 0, 'the attached writer host must remain untouched');
    await companion.close();
  } finally {
    await pool.closeAll();
  }
});

test('an attachment close failure terminates only its websocket and releases the host pin', async () => {
  const { pool, hosts } = createHarness();
  try {
    const active = await pool.createSession(
      sessionOptions({ invocationId: 'turn-active', sessionId: 'native-thread-1' }),
    );
    active.rememberSession('native-thread-1');
    const companion = await pool.createSessionAttachment(
      sessionOptions({ invocationId: 'realtime-close-failure', sessionId: 'native-thread-1' }),
    );
    const companionConnection = hosts[0].connections[1];
    companionConnection.close = async () => {
      throw new Error('websocket close failed');
    };

    await assert.rejects(companion.close(), /websocket close failed/);
    assert.equal(companionConnection.terminateCalls, 1, 'the failed attachment socket receives a bounded fallback');
    assert.equal(hosts[0].closeCalls, 0, 'the normal writer host must not be terminated with its attachment');
    await active.close();
    assert.equal(pool.getMetrics().warmHostCount, 1, 'the failed attachment must not leave a hidden host pin');
  } finally {
    await pool.closeAll();
  }
});

test('pool shutdown closes an attached writer host once and tolerates late session cleanup', async () => {
  const { pool, hosts } = createHarness();
  const active = await pool.createSession(
    sessionOptions({ invocationId: 'turn-active', sessionId: 'native-thread-1' }),
  );
  active.rememberSession('native-thread-1');
  const companion = await pool.createSessionAttachment(
    sessionOptions({ invocationId: 'realtime-active', sessionId: 'native-thread-1' }),
  );

  await pool.closeAll();
  assert.equal(hosts[0].closeCalls, 1);
  assert.deepEqual(pool.getMetrics(), {
    liveHostCount: 0,
    activeLeaseCount: 0,
    warmHostCount: 0,
    coldStartCount: 1,
    warmHitCount: 0,
    evictionCount: 0,
  });

  await Promise.all([active.close(), companion.close()]);
  assert.equal(hosts[0].closeCalls, 1, 'late websocket cleanup must not close the provider host twice');
  assert.equal(pool.getMetrics().warmHostCount, 0, 'late attachment release must not resurrect a warm host');
});

test('the F306 Realtime route keeps its deployment admission', () => {
  assert.equal(isNativeRealtimeCompanionDeployment('alpha'), true);
  assert.equal(isNativeRealtimeCompanionDeployment('production'), false);
  assert.equal(isNativeRealtimeCompanionDeployment(undefined), false);
});
