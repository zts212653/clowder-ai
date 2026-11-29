/**
 * F325: per-turn outbound bytes (usage line + one thread notice).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';

const { parseNettopReading, parseProcessTable, loopbackProxyPorts, readNettop, readProcessTable } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/host-readings.js'
);
const { parseProcessMarkers } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/process-markers.js'
);
const { EgressLedger } = await import('../dist/domains/cats/services/agents/invocation/egress/EgressLedger.js');
const { InvocationEgressMeter } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/InvocationEgressMeter.js'
);
const { MemoryEgressRecentStore, typicalTxBytes } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/EgressRecentStore.js'
);
const { egressAlertNoticeContent } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/egress-alert-notice.js'
);
const { withInvocationEgress } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/egress-metadata.js'
);
const { creditOwner, baselineEpoch, OwnerEpochs } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/owner-epochs.js'
);
const { InvocationProcessBindings, invocationProcessBindings } = await import(
  '../dist/utils/invocation-process-binding.js'
);
const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
const { AcpAgentService } = await import('../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js');
const { createHarness, sessionOptions } = await import('./helpers/codex-host-pool-harness.js');

const PROXY = new Set([7897]);
const tick = () => new Promise((resolve) => setImmediate(resolve));

// ── Host readings ────────────────────────────────────────────────────────────────────────────────

test('nettop: sockets are attributed to the process line above them; only internet or proxy peers are outbound', () => {
  const homeApi = new URL('http://127.0.0.1:3004');
  const text = [
    ',bytes_in,bytes_out,',
    '2.1.331.94007,124285,6553905,',
    'tcp4 127.0.0.1:60042<->127.0.0.1:7897,6046,1459166,',
    `tcp4 127.0.0.1:62701<->${homeApi.host},184,510,`,
    'tcp4 127.0.0.1:53627<->*:*,,,',
    'Some, Odd Name.4242,1,2,',
    'tcp6 ::1.54836<->::1.7897,10,20,',
    'tcp4 192.168.1.5:50000<->142.250.1.1:443,300,400,',
    'udp6 *.5353<->*.*,95776492,29241933,',
  ].join('\n');
  assert.deepEqual(parseNettopReading(text, PROXY), [
    { pid: 94007, key: '94007 tcp4 127.0.0.1:60042<->127.0.0.1:7897', outbound: true, txBytes: 1459166, rxBytes: 6046 },
    {
      pid: 94007,
      key: `94007 tcp4 127.0.0.1:62701<->${homeApi.host}`,
      outbound: false,
      loopbackPort: Number(homeApi.port),
      txBytes: 510,
      rxBytes: 184,
    },
    { pid: 4242, key: '4242 tcp6 ::1.54836<->::1.7897', outbound: true, txBytes: 20, rxBytes: 10 },
    { pid: 4242, key: '4242 tcp4 192.168.1.5:50000<->142.250.1.1:443', outbound: true, txBytes: 400, rxBytes: 300 },
  ]);
});

test('process table: pid, parent and start time from `ps -ax -o pid=,ppid=,lstart=`', () => {
  const table = parseProcessTable(
    '    1     0 Fri Oct 23 14:02:43 2026    \n94007 96057 Wed Nov 25 01:18:26 2026\njunk\n',
  );
  assert.deepEqual(
    [...table.values()],
    [
      { pid: 1, ppid: 0, startedAt: 'Fri Oct 23 14:02:43 2026' },
      { pid: 94007, ppid: 96057, startedAt: 'Wed Nov 25 01:18:26 2026' },
    ],
  );
});

test('proxy ports come from loopback proxy variables only', () => {
  const ports = loopbackProxyPorts({
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    ALL_PROXY: 'socks5://localhost:7898',
    http_proxy: 'http://proxy.corp.example:8080',
    https_proxy: 'not a url',
  });
  assert.deepEqual([...ports].sort(), [7897, 7898]);
});

// ── Ledger ───────────────────────────────────────────────────────────────────────────────────────

const reading = (pid, key, txBytes, outbound = true) => ({ pid, key: `${pid} ${key}`, outbound, txBytes, rxBytes: 0 });
const proc = (pid, creditTo, startedForTurn = true, identity = `${pid}@t0`) => ({
  identity,
  pid,
  creditTo,
  startedForTurn,
  epoch: 1,
});

test('ledger: growth is charged per socket, and a closed socket never takes bytes back', () => {
  const ledger = new EgressLedger();
  const p = [proc(10, 't1')];
  assert.equal(ledger.apply([reading(10, 'a', 100), reading(10, 'b', 50)], p).get('t1').txBytes, 150);
  assert.equal(ledger.apply([reading(10, 'a', 120)], p).get('t1').txBytes, 20, 'b closed: its 50 stays counted');
  assert.equal(ledger.apply([reading(10, 'a', 5)], p).get('t1').txBytes, 5, 'smaller counter = new socket, same port');
  assert.equal(ledger.apply([reading(10, 'a', 5), reading(10, 'mcp', 999, false)], p).get('t1').txBytes, 0);
});

test('ledger: a never-read older process is a baseline; a process left out of a reading keeps its baseline', () => {
  const ledger = new EgressLedger();
  assert.equal(ledger.apply([reading(20, 'ws', 5_000_000)], [proc(20, 'B', false)]).get('B'), undefined);
  // Not read for a while (idle pooled host), then absorbed by nobody, then the new owner's growth only.
  assert.equal(ledger.apply([reading(20, 'ws', 9_000_000)], [proc(20, null)]).size, 0);
  assert.equal(ledger.apply([reading(20, 'ws', 9_000_700)], [proc(20, 'C', false)]).get('C').txBytes, 700);
  // A pid reused by a new process is a new identity.
  assert.equal(
    ledger.apply([reading(20, 'ws', 300)], [proc(20, 'D', false, '20@t1')]).get('D'),
    undefined,
    'a reused pid starts as a baseline, not as growth of the old process',
  );
});

// ── Owner epochs: growth is credited only where its owner is certain (Sol6.1 R2, P1-2) ──────────────

test('owner epochs: same owner, a returned lease, and everything uncertain', () => {
  const epochs = new OwnerEpochs();
  epochs.change(42, 'A'); // 1
  epochs.change(42, null); // 2: returned, idle
  epochs.change(42, 'B'); // 3
  const ownerAt = (epoch) => epochs.ownerAt(42, epoch);
  const span = (base, start, end) => creditOwner({ base, start, end, ownerAt });
  assert.equal(span(1, 1, 1), 'A', 'no change since the baseline');
  assert.equal(span(1, 2, 2), 'A', "one change to idle: the returning turn's tail");
  assert.equal(span(2, 3, 3), null, 'idle then a new lease: idle bytes go to nobody');
  assert.equal(span(1, 3, 3), null, 'returned and re-leased before the reading: dropped, never given to A');
  assert.equal(span(3, 2, 3), null, 'owner changed while the reading ran');
  assert.equal(span(undefined, 3, 3), 'B', 'never read: current owner (counted whole only if started for it)');
  assert.equal(span(null, 3, 3), null, 'a baseline taken during a change is not trusted');
  assert.equal(baselineEpoch({ start: 2, end: 3 }), null);
  // null (nobody) and undefined (unknown) are different answers: an unknown owner never earns a tail.
  assert.equal(creditOwner({ base: 1, start: 2, end: 2, ownerAt: (e) => (e === 1 ? 'A' : undefined) }), null);
});

// ── Meter: a fake host world driven through the real binding registry ────────────────────────────

const lstart = (ms) => new Date(ms).toString().slice(0, 24);

function world(overrides = {}) {
  let now = Date.parse('2026-11-25T09:00:00Z');
  const table = new Map();
  const tx = new Map();
  const env = new Map();
  const bindings = new InvocationProcessBindings();
  const alerts = [];
  const add = (pid, ppid, startedMs = now, environment = '') => {
    table.set(pid, { pid, ppid, startedAt: lstart(startedMs) });
    env.set(pid, environment);
  };
  const meter = new InvocationEgressMeter({
    recentStore: new MemoryEgressRecentStore(),
    notifyAlert: async (event) => alerts.push(event),
    readProcessTable: async () => new Map(table),
    readMarkers: async (pids) =>
      new Map(pids.filter((pid) => table.has(pid)).map((pid) => [pid, parseProcessMarkers(env.get(pid) ?? '')])),
    readNettop: async (pids) =>
      pids.flatMap((pid) => [...(tx.get(pid) ?? new Map())].map(([key, bytes]) => reading(pid, key, bytes))),
    bindings,
    hostPid: 1000,
    now: () => now,
    intervalMs: 3_600_000,
    ...overrides,
  });
  const send = (pid, key, bytes) => {
    const sockets = tx.get(pid) ?? new Map();
    sockets.set(key, bytes);
    tx.set(pid, sockets);
  };
  const begin = (name, catId = `cat-${name}`) =>
    meter.beginTurn({ invocationId: name, catId, threadId: `thread-${name}`, userId: 'u' });
  return { meter, bindings, alerts, add, send, tx, begin, advance: (ms) => (now += ms), now: () => now };
}

test("meter: a turn is charged for its whole tree (tool child included), never for the API's other children", async () => {
  const w = world();
  const turn = w.begin('inv-1', 'gemini-neon');
  w.add(2000, 1000);
  w.add(2001, 2000);
  w.add(2002, 2001, w.now() + 1000);
  w.add(3000, 1000);
  w.bindings.bind('inv-1', 2000, { fresh: true }); // a per-turn CLI, as spawnCli binds it
  w.send(2001, 'model', 40_000_000);
  w.send(2002, 'push', 2_000_000);
  w.send(3000, 'fetch', 9_000_000);
  assert.equal((await turn.snapshot()).txBytes, 42_000_000);
  turn.end();
});

test("meter: a turn nothing bound is found among the API's children by its own invocation marker", async () => {
  const w = world();
  const turn = w.begin('inv-claude', 'opus55');
  w.add(4000, 1000, w.now(), 'claude --resume x CAT_CAFE_INVOCATION_ID=other-turn');
  w.add(4001, 1000, w.now(), 'claude --resume y CAT_CAFE_INVOCATION_ID=inv-claude');
  w.send(4000, 'proxy', 777);
  w.send(4001, 'proxy', 6_500_000);
  assert.equal((await turn.snapshot()).txBytes, 6_500_000);
  turn.end();
});

test('meter: never observed is reported as not measured, not zero', async () => {
  const w = world();
  const turn = w.begin('inv-remote');
  assert.deepEqual(await turn.snapshot(), { unmeasured: true });
  turn.end();
});

// Sol6.1 review of #7457 (P1-2): lease boundaries.
test("review P1-2: a pooled host's idle traffic is charged to nobody, not to the next turn", async () => {
  const w = world();
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'keep-alive', 10_000_000);
  const a = w.begin('A');
  const releaseA = w.bindings.bind('A', 42);
  await a.snapshot();
  releaseA();
  a.end();
  await w.meter.idle();
  w.advance(30_000);
  w.send(42, 'keep-alive', 310_000_000);
  const b = w.begin('B');
  const releaseB = w.bindings.bind('B', 42);
  const observed = await b.snapshot();
  releaseB();
  b.end();
  assert.equal(observed.txBytes, 0);
  assert.equal(w.alerts.length, 0, "no false notice in B's thread");
});

test('review P1-2: upload on a reused host before the first periodic reading belongs to the turn', async () => {
  const w = world();
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'keep-alive', 0);
  const a = w.begin('A');
  w.bindings.bind('A', 42);
  await w.meter.idle(); // the lease-start reading (~50 ms in production) takes the baseline
  w.send(42, 'keep-alive', 20_000_000);
  w.send(42, 'fresh-connection', 4_000_000);
  w.advance(3_000);
  assert.equal((await a.snapshot()).txBytes, 24_000_000);
  a.end();
});

test("review P1-2: bytes sent before a pooled host is returned still reach the reply's final reading", async () => {
  const w = world();
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'keep-alive', 10_000_000);
  const a = w.begin('A');
  const releaseA = w.bindings.bind('A', 42);
  await a.snapshot(); // baseline 10 MB
  w.send(42, 'keep-alive', 15_000_000);
  await a.snapshot();
  w.send(42, 'keep-alive', 20_000_000);
  releaseA(); // Codex Client cleanup / ACP release precede the provider's done
  assert.equal((await a.snapshot()).txBytes, 10_000_000);
  a.end();
});

test('review P1-2: a takeover keeps what each owner was read sending and drops the unreadable gap', async () => {
  const w = world();
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'keep-alive', 0);
  const a = w.begin('A');
  const b = w.begin('B');
  w.bindings.bind('A', 42);
  await w.meter.idle(); // the lease-start baseline (production: ~0.1 s after bind)
  w.send(42, 'keep-alive', 5_000_000);
  assert.equal((await a.snapshot()).txBytes, 5_000_000, "read during A's lease");
  w.send(42, 'keep-alive', 7_000_000); // 2 MB nobody reads before the takeover
  w.bindings.bind('B', 42);
  w.send(42, 'keep-alive', 9_000_000);
  await w.meter.idle();
  w.send(42, 'keep-alive', 10_000_000);
  assert.equal((await a.snapshot()).txBytes, 5_000_000, "the gap across the change is not A's to keep");
  assert.equal((await b.snapshot()).txBytes, 1_000_000, 'B is counted from its first certain reading');
  a.end();
  b.end();
});

// Sol6.1 R2 counterexample: release and re-lease before the settlement runs.
test('review P1-2: the next lease sending before the release is read never lands on the releasing turn', async () => {
  const w = world();
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'reused-connection', 0);
  const a = w.begin('A');
  const b = w.begin('B');
  const release = w.bindings.bind('A', 42);
  await w.meter.idle();
  w.send(42, 'reused-connection', 7_000_000);
  release();
  w.bindings.bind('B', 42);
  w.send(42, 'reused-connection', 9_000_000);
  await w.meter.idle();
  const observed = { A: (await a.snapshot()).txBytes, B: (await b.snapshot()).txBytes };
  a.end();
  b.end();
  assert.ok(observed.A <= 7_000_000 && observed.B <= 2_000_000, JSON.stringify(observed));
});

test('review P1-2: a periodic reading in flight when the owner changes credits nobody', async () => {
  let releaseNettop;
  const gate = new Promise((resolve) => {
    releaseNettop = resolve;
  });
  let holdNext = false;
  const w = world();
  const plainNettop = w.meter.deps.readNettop;
  w.meter.deps.readNettop = async (pids) => {
    if (holdNext) {
      holdNext = false;
      await gate;
    }
    return plainNettop(pids);
  };
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'keep-alive', 0);
  const a = w.begin('A');
  const b = w.begin('B');
  const release = w.bindings.bind('A', 42);
  await w.meter.idle();
  holdNext = true;
  const inFlight = w.meter.sample(); // reads 42 as A's, then waits on nettop
  await tick();
  release();
  w.bindings.bind('B', 42);
  w.send(42, 'keep-alive', 4_000_000);
  releaseNettop();
  await inFlight;
  await w.meter.idle();
  assert.equal((await a.snapshot()).txBytes, 0);
  assert.equal((await b.snapshot()).txBytes, 0);
  a.end();
  b.end();
});

test('review P1-2: a periodic reading queued before a lease starts does not charge the new turn the idle bytes', async () => {
  const w = world();
  w.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  w.send(42, 'keep-alive', 1_000);
  const other = w.begin('keeps-meter-running');
  const queued = w.meter.sample(); // queued while 42 is idle
  w.send(42, 'keep-alive', 500_000_000);
  const b = w.begin('B');
  w.bindings.bind('B', 42); // lease begins before the queued reading runs
  await queued;
  assert.equal((await b.snapshot()).txBytes, 0);
  b.end();
  other.end();
});

// Sol6.1 R3 counterexamples: a first observation is only credited with proof it began in this lease.
for (const observedDuringA of [true, false]) {
  test(`review P1-2: a child born under A, first read ${observedDuringA ? 'under A' : 'after the handoff'}, is never B's`, async () => {
    const w = world();
    const b = w.begin('B'); // B starts preparing before it acquires the host
    w.advance(2_000);
    const a = w.begin('A');
    w.add(42, 1000);
    const release = w.bindings.bind('A', 42);
    await w.meter.idle();
    w.advance(1_000);
    w.add(43, 42); // born under A, later than B began preparing
    w.send(43, 'connection', 300_000_000);
    if (observedDuringA) await a.snapshot();
    release();
    w.bindings.bind('B', 42);
    await w.meter.idle();
    const recordedB = (await b.snapshot())?.txBytes ?? 0;
    a.end();
    b.end();
    assert.equal(recordedB, 0);
    assert.equal(w.alerts.filter((event) => event.catId === 'cat-B').length, 0, "no notice in B's thread");
  });
}

test("review P1-2: a failed first reading does not hand the old owner's upload to a preparing turn", async () => {
  let readable = true;
  const w = world();
  const plainNettop = w.meter.deps.readNettop;
  w.meter.deps.readNettop = async (pids) => (readable ? plainNettop(pids) : null);
  const b = w.begin('B');
  w.advance(2_000);
  const a = w.begin('A');
  w.add(42, 1000);
  readable = false;
  const release = w.bindings.bind('A', 42);
  await w.meter.idle();
  w.send(42, 'connection', 300_000_000);
  release();
  w.bindings.bind('B', 42);
  readable = true;
  await w.meter.idle();
  const recordedB = (await b.snapshot())?.txBytes ?? 0;
  a.end();
  b.end();
  assert.equal(recordedB, 0);
});

test("review P1-2: start times are one-second; same second as a pooled lease is a baseline, under a fresh root it is the turn's", async () => {
  const pooled = world();
  const p = pooled.begin('P');
  pooled.add(42, 1000, Date.parse('2026-11-25T00:00:00Z'));
  pooled.add(43, 42); // same second as the lease below
  pooled.send(43, 'connection', 5_000_000);
  pooled.bindings.bind('P', 42);
  assert.equal((await p.snapshot()).txBytes, 0, 'not proven to have started in this lease');
  p.end();
  const fresh = world();
  const f = fresh.begin('F');
  fresh.add(50, 1000);
  fresh.add(51, 50);
  fresh.send(51, 'connection', 5_000_000);
  fresh.bindings.bind('F', 50, { fresh: true });
  assert.equal((await f.snapshot()).txBytes, 5_000_000, "a per-turn CLI's tree is the turn's whole");
  f.end();
});

// Sol6.1 review (P1-1): storage never holds a reply or a cleanup.
test("review P1-1: an unanswered recent-turns read does not hold the reply's reading", async () => {
  const w = world({ recentStore: { recent: () => new Promise(() => {}), record: () => new Promise(() => {}) } });
  w.add(42, 1000);
  const a = w.begin('A');
  w.bindings.bind('A', 42);
  w.send(42, 'model', 1_000);
  const result = await Promise.race([
    a.snapshot().then(() => 'returned'),
    new Promise((resolve) => setTimeout(() => resolve('blocked'), 2_100)),
  ]);
  assert.equal(result, 'returned');
  assert.equal(a.end(), undefined, 'end returns at once even though the record never settles');
});

// Sol6.1 review (P2): the notice is retried until it gets through, once per turn.
test('review P2: a failed notice is retried on later readings; the turn gets exactly one', async () => {
  let attempts = 0;
  let delivered = 0;
  const w = world({
    notifyAlert: async () => {
      attempts++;
      if (attempts === 1) throw new Error('fixture: transient append failure');
      delivered++;
    },
  });
  w.add(42, 1000);
  const a = w.begin('A');
  w.bindings.bind('A', 42);
  w.send(42, 'upload', 0);
  await a.snapshot();
  w.send(42, 'upload', 310_000_000);
  await a.snapshot();
  await tick();
  for (let i = 0; i < 3; i++) {
    w.advance(3_000);
    await a.snapshot();
    await tick();
  }
  a.end();
  await tick();
  assert.equal(delivered, 1);
  assert.equal(attempts, 2);
});

// Sol6.1 R2 counterexample: the failure arrives after the turn ended.
test('review P2: a notice that fails after its turn ended is still delivered once', async () => {
  let failFirst;
  const first = new Promise((_, reject) => {
    failFirst = reject;
  });
  let attempts = 0;
  let delivered = 0;
  const w = world({
    notifyAlert: async () => {
      attempts++;
      if (attempts === 1) return first;
      delivered++;
    },
  });
  w.add(42, 1000);
  const a = w.begin('A');
  const other = w.begin('other');
  w.bindings.bind('A', 42, { fresh: true }); // the turn's own process (spawnCli)
  w.send(42, 'upload', 310_000_000);
  await a.snapshot();
  a.end();
  failFirst(new Error('fixture: append rejected after the invocation ended'));
  await tick();
  await w.meter.sample();
  await tick();
  other.end();
  assert.equal(delivered, 1);
  assert.equal(attempts, 2);
});

test('meter: five minutes of heavy sending crosses the line once; the turn keeps counting', async () => {
  const w = world();
  const a = w.begin('inv-video', 'gemini-neon');
  w.add(5000, 1000);
  w.bindings.bind('inv-video', 5000, { fresh: true }); // a per-turn CLI, as spawnCli binds it
  for (let second = 0; second <= 600; second += 3) {
    w.send(5000, 'upload', second * 1_100_000); // the 11-24 uplink
    await w.meter.sample();
    w.advance(3_000);
  }
  await tick();
  const egress = await a.snapshot();
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0].alert.reason, 'burst');
  assert.equal(egress.txBytes, 660_000_000);
  assert.equal(egress.alert.reason, 'burst');
  a.end();
});

test('meter: a normal long Claude turn (p99.9 of 14 days: 142 MB in its busiest 5 minutes) stays quiet', async () => {
  const w = world();
  const a = w.begin('inv-long', 'opus55');
  w.add(6000, 1000);
  w.bindings.bind('inv-long', 6000, { fresh: true }); // a per-turn CLI, as spawnCli binds it
  for (let minute = 1; minute <= 30; minute += 1) {
    w.send(6000, 'proxy', minute * 28_000_000);
    await w.meter.sample();
    w.advance(60_000);
  }
  assert.equal(w.alerts.length, 0);
  assert.equal((await a.snapshot()).txBytes, 840_000_000);
  a.end();
});

test('meter: a slow turn that crosses 1 GB in total gets the total notice', async () => {
  const w = world();
  const a = w.begin('inv-slow', 'gemini-carbon');
  w.add(7000, 1000);
  w.bindings.bind('inv-slow', 7000, { fresh: true }); // a per-turn CLI, as spawnCli binds it
  for (let minute = 1; minute <= 30; minute += 1) {
    w.send(7000, 'proxy', minute * 40_000_000);
    await w.meter.sample();
    w.advance(60_000);
  }
  await tick();
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0].alert.reason, 'total');
  a.end();
});

test("meter: the usual turn is the median of the cat's recent observed turns", async () => {
  const store = new MemoryEgressRecentStore();
  for (const value of [10e6, 12e6, 9e6, 300e6, 11e6]) await store.record('opus55', value);
  const w = world({ recentStore: store });
  const a = w.begin('inv-typ', 'opus55');
  w.add(8000, 1000);
  w.bindings.bind('inv-typ', 8000, { fresh: true }); // a per-turn CLI, as spawnCli binds it
  w.send(8000, 'proxy', 3_000_000);
  assert.equal((await a.snapshot()).typicalTxBytes, 11e6);
  a.end();
  await tick();
  assert.equal((await store.recent('opus55')).at(-1), 3_000_000);
  assert.equal(typicalTxBytes([1, 2, 3, 4]), undefined, 'four turns are not enough to call anything usual');
});

test('notice names the cat, what it sent and the usual turn', () => {
  const content = egressAlertNoticeContent({
    invocationId: 'i',
    catId: 'unregistered-cat',
    threadId: 't',
    userId: 'u',
    alert: { reason: 'burst', txBytes: 412_000_000, atMs: 0 },
    burstTxBytes: 330_000_000,
    typicalTxBytes: 10_000_000,
  });
  assert.equal(
    content,
    'unregistered-cat 这一轮已经往外传了 412MB，其中最近 5 分钟传了 330MB（平时一轮约 10MB）。要停就点停止。',
  );
});

// ── Turn terminals (Sol6.1 review P1-3, P1-1) ─────────────────────────────────────────────────────

function invocationFixture(name, meter) {
  return {
    deps: {
      registry: {
        create: async () => ({ invocationId: name, callbackToken: 'fixture-only' }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:13022',
      egressMeter: meter,
    },
    params: { catId: 'codex', userId: 'u1', threadId: 'egress-thread', prompt: 'offline fixture', isLastCat: true },
  };
}

const fixedMeter = (value, calls = { end: 0 }) => ({
  beginTurn: () => ({ snapshot: async () => value, end: () => calls.end++ }),
});

const egressInfo = (messages) =>
  messages
    .filter((m) => m.type === 'system_info')
    .map((m) => JSON.parse(m.content))
    .filter((p) => p.type === 'invocation_egress');

test('review P1-3: a normal done keeps model and usage and carries the egress', async () => {
  const value = { txBytes: 300_000_000, rxBytes: 123 };
  const calls = { end: 0 };
  const f = invocationFixture('egress-normal', fixedMeter(value, calls));
  const metadata = { provider: 'openai', model: 'gpt-6.1-sol', usage: { inputTokens: 10, outputTokens: 2 } };
  const service = {
    async *invoke() {
      yield { type: 'text', catId: 'codex', content: 'ok', metadata, timestamp: Date.now() };
      yield { type: 'done', catId: 'codex', metadata, timestamp: Date.now() };
    },
  };
  const messages = await Array.fromAsync(invokeSingleCat(f.deps, { ...f.params, service }));
  const done = messages.find((m) => m.type === 'done' && m.metadata);
  assert.equal(done.metadata.model, metadata.model);
  assert.equal(done.metadata.usage.inputTokens, 10);
  assert.equal(done.metadata.usage.outputTokens, 2);
  assert.deepEqual(done.metadata.egress, value);
  assert.deepEqual(egressInfo(messages).at(-1).egress, value);
  assert.ok(
    messages.findIndex((m) => m.type === 'system_info' && m.content.includes('invocation_egress')) <
      messages.findIndex((m) => m.type === 'done'),
  );
  assert.equal(calls.end, 1);
});

test('review P1-3: a cancellation terminal without metadata still carries the measured egress', async () => {
  const value = { txBytes: 300_000_000, rxBytes: 123 };
  const f = invocationFixture('egress-cancel', fixedMeter(value));
  const service = {
    async *invoke() {
      yield {
        type: 'text',
        catId: 'codex',
        content: 'partial',
        metadata: { provider: 'openai', model: 'x' },
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: 'codex', errorCode: 'INVOCATION_CANCELLED', timestamp: Date.now() };
    },
  };
  const messages = await Array.fromAsync(invokeSingleCat(f.deps, { ...f.params, service }));
  assert.deepEqual(egressInfo(messages).at(-1).egress, value);
});

test('review P1-3: a provider that throws ends with a host-synthesized done that still carries the egress', async () => {
  const value = { txBytes: 1_000, rxBytes: 1 };
  const f = invocationFixture('egress-throw', fixedMeter(value));
  const service = {
    async *invoke() {
      yield {
        type: 'text',
        catId: 'codex',
        content: 'partial',
        metadata: { provider: 'openai', model: 'x' },
        timestamp: Date.now(),
      };
      throw new Error('fixture provider crash');
    },
  };
  const messages = await Array.fromAsync(invokeSingleCat(f.deps, { ...f.params, service }));
  assert.ok(messages.some((m) => m.type === 'done'));
  assert.deepEqual(egressInfo(messages).at(-1).egress, value);
});

test("review P1-3: the route persists the egress into the reply's existing metadata, and invents none", () => {
  const egress = { txBytes: 5, rxBytes: 1 };
  const existing = { provider: 'openai', model: 'gpt-6.1-sol', usage: { inputTokens: 1 } };
  assert.deepEqual(withInvocationEgress(existing, { type: 'invocation_egress', egress }), { ...existing, egress });
  assert.equal(withInvocationEgress(undefined, { type: 'invocation_egress', egress }), undefined);
  assert.equal(withInvocationEgress(existing, { type: 'invocation_usage', egress }), existing);
});

test('review P1-1: provider cleanup does not wait for the optional recent-turns record', async () => {
  let recordStarted = false;
  const w = world({
    recentStore: {
      recent: async () => [],
      record: () => {
        recordStarted = true;
        return new Promise(() => {});
      },
    },
  });
  w.add(42, 1000);
  w.send(42, 'model', 1_000);
  const f = invocationFixture('egress-close', w.meter);
  let providerClosed = false;
  const service = {
    async *invoke() {
      try {
        w.bindings.bind('egress-close', 42);
        await w.meter.sample();
        yield {
          type: 'text',
          catId: 'codex',
          content: 'partial',
          metadata: { provider: 'openai', model: 'x' },
          timestamp: Date.now(),
        };
        await new Promise(() => {});
      } finally {
        providerClosed = true;
      }
    },
  };
  const stream = invokeSingleCat(f.deps, { ...f.params, service });
  for (;;) {
    const next = await stream.next();
    if (next.done || next.value.type === 'text') break;
  }
  await stream.return();
  assert.equal(providerClosed, true);
  assert.equal(recordStarted, true, 'the record was started and left behind, not awaited');
});

// Sol6.1 R2 counterexample: a real Stop through the real routes persists the measured egress.
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');
const { routeParallel } = await import('../dist/domains/cats/services/agents/routing/route-parallel.js');
const { InvocationTracker } = await import('../dist/domains/cats/services/agents/invocation/InvocationTracker.js');
const { appendTestLifecycleResponseSource } = await import('./helpers/message-from-fixtures.js');

function routeDeps(service, meter) {
  let counter = 0;
  const messageStore = new MessageStore();
  const stored = [];
  const append = messageStore.append.bind(messageStore);
  messageStore.append = (input) => {
    const row = append(input);
    stored.push(row);
    return row;
  };
  return {
    services: { opus: service },
    stored,
    messageStore,
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: `egress-real-stop-${++counter}`, callbackToken: 'fixture-token' }),
        verify: () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: {
        get: async () => null,
        getParticipantsWithActivity: async () => [],
        consumeMentionRoutingFeedback: async () => null,
        updateParticipantActivity: async () => {},
      },
      apiUrl: 'http://127.0.0.1:13122',
      egressMeter: meter,
    },
    draftStore: { delete: async () => {}, touch: async () => {}, upsert: async () => {} },
    toolEventLog: { append: async () => {}, updateSummary: async () => {} },
    socketManager: { broadcastToRoom: () => {} },
  };
}

for (const [name, route, mode] of [
  ['serial', routeSerial],
  ['parallel', routeParallel],
  ['serial-drain', routeSerial, 'drain'],
  ['parallel-drain', routeParallel, 'drain'],
]) {
  for (const stop of [false, true]) {
    test(`review P1-3: ${name} ${stop ? 'Stop' : 'natural completion'} persists the egress on the response`, async () => {
      const tracker = new InvocationTracker();
      const threadId = `egress-stop-${name}-${stop}`;
      const value = { txBytes: 300_000_000, rxBytes: 12 };
      const meter = { beginTurn: () => ({ snapshot: async () => value, end: () => {} }) };
      const service = {
        cancellationMode: mode,
        async *invoke() {
          yield {
            type: 'text',
            catId: 'opus',
            content: 'partial text',
            metadata: { provider: 'anthropic', model: 'claude-opus-5-5' },
            timestamp: Date.now(),
          };
          if (stop) tracker.cancel(threadId, 'opus', 'user1', 'user_cancel');
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        },
      };
      const deps = routeDeps(service, meter);
      const batch = tracker.startAll(threadId, ['opus'], 'user1');
      await Array.fromAsync(
        route(deps, ['opus'], 'offline fixture', 'user1', threadId, {
          signal: batch.signal,
          signalForCat: (catId) => tracker.getController(threadId, catId)?.signal,
          onLifecycleInvocationStarted: async (input) => {
            const row = await appendTestLifecycleResponseSource(deps.messageStore, {
              ...input,
              timestamp: input.startedAt,
            });
            return {
              responseMessageId: row.id,
              priorFrontierMessageId: null,
              activeRun: {
                threadId,
                targetId: input.catId,
                invocationId: input.invocationId,
                responseMessageId: row.id,
                inputEntryIds: [],
                inputMessageIds: [],
                privateInputEntryIds: [],
                startedAt: input.startedAt,
              },
            };
          },
        }),
      );
      const response = deps.stored
        .map((row) => deps.messageStore.getById(row.id))
        .find((row) => row.lifecycle?.kind === 'response');
      assert.equal(response?.lifecycle.status, stop ? 'canceled' : 'completed');
      assert.deepEqual(response?.metadata?.egress, value);
      assert.equal(response?.metadata?.model, 'claude-opus-5-5', 'model and provider are kept');
    });
  }
}

// ── Carriers bind the process serving the turn ───────────────────────────────────────────────────

function recordBindings() {
  const changes = [];
  const unsubscribe = invocationProcessBindings.subscribe((change) => changes.push(change));
  return { changes, unsubscribe };
}

test('Codex pool: a warm host is bound to the turn holding its lease, and released with it', async () => {
  const { pool, hosts } = createHarness();
  const seen = recordBindings();
  try {
    const first = await pool.createSession(sessionOptions({ invocationId: 'turn-a' }));
    hosts[0].pid = 4242;
    await first.close();
    const second = await pool.createSession(sessionOptions({ invocationId: 'turn-b' }));
    assert.equal(hosts.length, 1, 'same warm host');
    assert.equal(invocationProcessBindings.current().get(4242), 'turn-b');
    await second.close();
    assert.equal(invocationProcessBindings.current().has(4242), false);
    assert.deepEqual(seen.changes, [
      { pid: 4242, from: null, to: 'turn-b', fresh: false },
      { pid: 4242, from: 'turn-b', to: null, fresh: false },
    ]);
  } finally {
    seen.unsubscribe();
    await pool.closeAll();
  }
});

test('ACP: the carrier process is bound after acquire and released before the lease and the done', async () => {
  const id = 'f325-acp-egress';
  catRegistry.register(id, {
    ...catRegistry.tryGet('opus').config,
    id,
    clientId: 'acp',
    configurationSource: 'native_tool',
    defaultModel: 'pro',
  });
  const order = [];
  const seen = invocationProcessBindings.subscribe((change) => order.push(change.to ? 'bind' : 'unbind'));
  const client = {
    pid: 5150,
    recentCapacitySignal: null,
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
    cancelSession() {},
    async newSession() {
      return { sessionId: 's1', configOptions: [] };
    },
    async loadSession() {
      return { sessionId: 's1', configOptions: [] };
    },
    async setSessionConfigOption() {
      return { sessionId: 's1', configOptions: [] };
    },
    async *promptStream(sessionId) {
      yield { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } };
    },
  };
  const service = new AcpAgentService({
    catId: id,
    pool: {
      async acquire(poolKey) {
        order.push('acquire');
        return {
          client,
          poolKey,
          release() {
            order.push('release');
          },
        };
      },
    },
    poolKey: { projectPath: '/tmp', providerProfile: id },
    projectRoot: '/tmp',
    providerName: 'dsh',
    modelName: '',
  });
  try {
    for await (const message of service.invoke('hi', { auditContext: { invocationId: 'acp-turn', threadId: 't' } })) {
      if (message.type === 'done') order.push('done');
    }
  } finally {
    seen();
  }
  assert.deepEqual(order, ['acquire', 'bind', 'unbind', 'release', 'done']);
});

// ── Real nettop ──────────────────────────────────────────────────────────────────────────────────

test(
  "real nettop: a turn's child process is charged for what it sends through the proxy port",
  { skip: process.platform !== 'darwin' },
  async () => {
    const sink = net.createServer((socket) => socket.on('data', () => {}).on('error', () => {}));
    sink.listen(0, '127.0.0.1');
    await once(sink, 'listening');
    const port = sink.address().port;
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const c=require('net').connect(${port},'127.0.0.1',()=>{c.write(Buffer.alloc(3_000_000));setTimeout(()=>{c.write(Buffer.alloc(2_000_000))},900)});setTimeout(()=>process.exit(0),6000)`,
      ],
      { stdio: 'ignore' },
    );
    const proxyPorts = new Set([port]);
    const bindings = new InvocationProcessBindings();
    const meter = new InvocationEgressMeter({
      recentStore: new MemoryEgressRecentStore(),
      notifyAlert: async () => {},
      readProcessTable,
      readMarkers: async () => new Map(),
      readNettop: (pids) => readNettop(pids, proxyPorts),
      bindings,
      intervalMs: 300,
    });
    const handle = meter.beginTurn({ invocationId: 'real-turn', catId: 'opus55', threadId: 'th', userId: 'u' });
    const unbind = bindings.bind('real-turn', child.pid, { fresh: true }); // as spawnCli binds it
    try {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const egress = await handle.snapshot();
      assert.ok(egress, 'observed');
      assert.equal(egress.txBytes, 5_000_000);
    } finally {
      unbind();
      handle.end();
      child.kill();
      sink.close();
    }
  },
);
