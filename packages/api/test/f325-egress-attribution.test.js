/**
 * F325 follow-up: which processes a turn's "传出" is read from. Each case below is a way the shipped meter
 * missed a family on boot108 (2026-11-25/26); the bytes come back through the real nettop parser, so a
 * socket only counts when its peer really leaves the machine.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';

const { parseNettopReading, readNettop, readProcessTable } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/host-readings.js'
);
const { parseProcessMarkers, readProcessMarkers } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/process-markers.js'
);
const { InvocationEgressMeter } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/InvocationEgressMeter.js'
);
const { MemoryEgressRecentStore } = await import(
  '../dist/domains/cats/services/agents/invocation/egress/EgressRecentStore.js'
);
const { InvocationProcessBindings } = await import('../dist/utils/invocation-process-binding.js');

const PROXY = new Set([7897]);
const HOST = 1000;
const lstart = (ms) => new Date(ms).toString().slice(0, 24);

/** A host whose processes carry real-looking environments and whose sockets name their peers. */
function host(overrides = {}) {
  let now = Date.parse('2026-11-25T09:00:00Z');
  const table = new Map();
  const env = new Map();
  const sockets = new Map();
  const markerReads = [];
  const bindings = new InvocationProcessBindings();
  let localPort = 50_000;
  const nettopText = (pids) => {
    const lines = [',bytes_in,bytes_out,'];
    for (const pid of pids) {
      lines.push(`proc.${pid},0,0,`);
      for (const socket of sockets.get(pid)?.values() ?? []) lines.push(`${socket.label},0,${socket.tx},`);
    }
    return lines.join('\n');
  };
  const meter = new InvocationEgressMeter({
    recentStore: new MemoryEgressRecentStore(),
    notifyAlert: async () => {},
    readProcessTable: async () => new Map(table),
    readMarkers: async (pids) => {
      markerReads.push([...pids]);
      return new Map(pids.filter((pid) => table.has(pid)).map((pid) => [pid, parseProcessMarkers(env.get(pid) ?? '')]));
    },
    readNettop: async (pids) => parseNettopReading(nettopText(pids), PROXY),
    bindings,
    hostPid: HOST,
    now: () => now,
    intervalMs: 3_600_000,
    ...overrides,
  });
  return {
    meter,
    bindings,
    markerReads,
    /** A process; `environment` is what `ps eww` would show after its command. */
    add(pid, ppid, environment = '', startedMs = now) {
      table.set(pid, { pid, ppid, startedAt: lstart(startedMs) });
      env.set(pid, environment);
    },
    exit(pid) {
      table.delete(pid);
      sockets.delete(pid);
    },
    /** Total bytes a process has sent on one connection to `peer` (`host:port`). */
    send(pid, name, peer, tx) {
      const own = sockets.get(pid) ?? new Map();
      const socket = own.get(name) ?? { label: `tcp4 127.0.0.1:${localPort++}<->${peer}` };
      socket.tx = tx;
      own.set(name, socket);
      sockets.set(pid, own);
    },
    begin: (id, catId = `cat-${id}`) =>
      meter.beginTurn({ invocationId: id, catId, threadId: `thread-${id}`, userId: 'u' }),
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
  };
}

const marker = (id) => `CAT_CAFE_INVOCATION_ID=${id}`;

// ── Claude SDK (opus55, sonnet, Devin cats): no carrier binds it; its own marker is all there is ─────────

test('Claude: a process read before its turn was registered is still found once the turn begins', async () => {
  const h = host();
  const other = h.begin('already-running');
  h.add(4001, HOST, `claude --resume x HOME=/u ${marker('inv-claude')}`);
  await h.meter.sample(); // read while only another turn runs: not that turn's process
  const turn = h.begin('inv-claude', 'opus55');
  h.send(4001, 'model', '127.0.0.1:7897', 6_500_000);
  assert.equal((await turn.snapshot())?.txBytes, 6_500_000);
  turn.end();
  other.end();
});

test('Claude: a process started before the turn was registered is its turn all the same', async () => {
  const h = host();
  h.add(4001, HOST, `claude ${marker('inv-claude')}`, h.now() - 60_000);
  const turn = h.begin('inv-claude', 'sonnet');
  h.send(4001, 'model', '127.0.0.1:7897', 2_000_000);
  assert.equal((await turn.snapshot())?.txBytes, 2_000_000);
  turn.end();
});

test('Claude: a short helper bound to the turn does not hide the Claude process itself', async () => {
  const h = host();
  const turn = h.begin('inv-claude', 'opus55');
  h.add(5000, HOST);
  h.bindings.bind('inv-claude', 5000, { fresh: true });
  h.send(5000, 'probe', '127.0.0.1:7897', 3_000);
  h.add(4001, HOST, `claude ${marker('inv-claude')}`);
  h.send(4001, 'model', '127.0.0.1:7897', 6_500_000);
  assert.equal((await turn.snapshot())?.txBytes, 6_503_000);
  turn.end();
});

test('Claude: every process carrying the turn counts, including one that replaces an exited one', async () => {
  const h = host();
  const turn = h.begin('inv-claude', 'opus55');
  h.add(4001, HOST, marker('inv-claude'));
  h.send(4001, 'model', '127.0.0.1:7897', 1_000_000);
  assert.equal((await turn.snapshot())?.txBytes, 1_000_000);
  h.exit(4001);
  h.add(4002, HOST, marker('inv-claude'));
  h.send(4002, 'model', '127.0.0.1:7897', 2_000_000);
  assert.equal((await turn.snapshot())?.txBytes, 3_000_000);
  turn.end();
});

test("each of the API's children has its environment read once, not every few seconds", async () => {
  const h = host();
  const turn = h.begin('inv-claude');
  h.add(4001, HOST, marker('inv-claude'));
  h.add(4100, HOST, 'gh api /repos/x');
  await turn.snapshot();
  await turn.snapshot();
  h.add(4101, HOST, 'git fetch');
  await turn.snapshot();
  assert.deepEqual(h.markerReads, [[4001, 4100], [4101]]);
  turn.end();
});

// ── Codex: most turns run a direct app-server session (its own MCP credentials), started without a binding ──

test('Codex: a direct session the carrier never bound is found by its marker, even after a pooled lease it gave back', async () => {
  const h = host();
  const other = h.begin('another-cat'); // on the live host some other cat is nearly always mid-turn
  const turn = h.begin('inv-codex', 'codex62-sol');
  // CodexAgentService leases a pooled host first, then falls back to a direct session (its own
  // MCP credentials) and closes the lease; the direct session's process is never bound.
  h.add(9000, HOST, '', Date.parse('2026-11-25T00:00:00Z'));
  const release = h.bindings.bind('inv-codex', 9000);
  h.add(6000, HOST, `cli-supervisor.js -- codex app-server ${marker('inv-codex')}`);
  h.add(6001, 6000);
  await h.meter.sample(); // read while the pooled lease is still held
  release();
  h.send(6001, 'responses', '127.0.0.1:7897', 19_000_000);
  assert.equal((await turn.snapshot())?.txBytes, 19_000_000);
  turn.end();
  other.end();
});

// ── AGY: spawned per turn by spawnCli; its binding can go away while the turn and the process continue ──

test('AGY: a per-turn CLI keeps counting for its turn after its spawn binding is gone', async () => {
  const h = host();
  const turn = h.begin('inv-agy', 'gemini-carbon');
  h.add(7000, HOST); // cli-supervisor, no marker visible
  h.add(7001, 7000);
  const unbind = h.bindings.bind('inv-agy', 7000, { fresh: true });
  h.send(7001, 'model', '127.0.0.1:7897', 950_000);
  assert.equal((await turn.snapshot())?.txBytes, 950_000);
  unbind();
  await h.meter.idle();
  h.send(7001, 'model', '127.0.0.1:7897', 10_600_000);
  assert.equal((await turn.snapshot())?.txBytes, 10_600_000);
  turn.end();
});

// ── Devin: the Claude process talks to Clowder AI's Anthropic proxy (127.0.0.1:9877/<account>), which forwards
// to the Devin gateway (magpie, 127.0.0.1:3425) and on out ──────────────────────────────────────────────

test("Devin: bytes to the process's own model gateway on loopback leave the machine; Clowder AI's own API does not", async () => {
  const h = host();
  const turn = h.begin('inv-devin', 'devin-opus55');
  h.add(
    8000,
    HOST,
    `claude ANTHROPIC_BASE_URL=http://127.0.0.1:9877/devin-magpie-3425 CAT_CAFE_API_URL=http://127.0.0.1:3004 ${marker('inv-devin')}`,
  );
  h.send(8000, 'gateway', '127.0.0.1:9877', 4_000_000);
  h.send(8000, 'mcp', '127.0.0.1:3004', 900_000);
  assert.equal((await turn.snapshot())?.txBytes, 4_000_000);
  turn.end();
});

test('a gateway named by one cat does not make loopback traffic of another cat outbound', async () => {
  const h = host();
  const devin = h.begin('inv-devin');
  const claude = h.begin('inv-claude');
  h.add(8000, HOST, `ANTHROPIC_BASE_URL=http://127.0.0.1:3425 ${marker('inv-devin')}`);
  h.add(4001, HOST, marker('inv-claude'));
  h.send(8000, 'gateway', '127.0.0.1:3425', 1_000_000);
  h.send(4001, 'dev-server', '127.0.0.1:3425', 500_000);
  h.send(4001, 'model', '127.0.0.1:7897', 2_000_000);
  assert.equal((await claude.snapshot())?.txBytes, 2_000_000);
  assert.equal((await devin.snapshot())?.txBytes, 1_000_000);
  devin.end();
  claude.end();
});

// ── Never on another turn ───────────────────────────────────────────────────────────────────────────

test("an idle process carrying an ended turn's marker is nobody's", async () => {
  const h = host();
  h.add(6000, HOST, marker('ended-turn'));
  h.send(6000, 'idle', '127.0.0.1:7897', 5_000_000);
  const turn = h.begin('inv-new');
  h.add(6100, HOST, marker('inv-new'));
  h.send(6100, 'model', '127.0.0.1:7897', 1_000);
  assert.equal((await turn.snapshot())?.txBytes, 1_000);
  turn.end();
});

test("a pooled host started by a turn that is still running serves its lease, not its starter's marker", async () => {
  const h = host();
  const starter = h.begin('starter');
  const next = h.begin('next');
  h.add(9000, HOST, marker('starter'), Date.parse('2026-11-25T00:00:00Z'));
  h.send(9000, 'keep-alive', '127.0.0.1:7897', 0);
  const release = h.bindings.bind('starter', 9000);
  await h.meter.idle();
  h.send(9000, 'keep-alive', '127.0.0.1:7897', 1_000_000);
  await starter.snapshot();
  release(); // back in the pool, idle; its starter is still running
  await h.meter.idle();
  h.send(9000, 'keep-alive', '127.0.0.1:7897', 50_000_000);
  assert.equal((await starter.snapshot())?.txBytes, 1_000_000, "the idle host's traffic is not the starter's");
  h.bindings.bind('next', 9000);
  await h.meter.idle();
  h.send(9000, 'keep-alive', '127.0.0.1:7897', 52_000_000);
  assert.equal((await next.snapshot())?.txBytes, 2_000_000);
  starter.end();
  next.end();
});

// ── Not measured is said, not shown as a small number ───────────────────────────────────────────────

test('a turn with no process found on this machine is reported as not measured', async () => {
  const h = host();
  const turn = h.begin('inv-remote');
  assert.deepEqual(await turn.snapshot(), { unmeasured: true });
  turn.end();
});

// ── Production readers ──────────────────────────────────────────────────────────────────────────────

test(
  'macOS: one reading covers more than 20 processes (nettop rejects a 21st -p as a usage error)',
  { skip: process.platform !== 'darwin' },
  async () => {
    const children = Array.from({ length: 30 }, () =>
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' }),
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const readings = await readNettop([process.pid, ...children.map((child) => child.pid)], PROXY);
      assert.ok(Array.isArray(readings), 'a reading, not a failed one');
    } finally {
      for (const child of children) child.kill('SIGKILL');
      await Promise.all(children.map((child) => once(child, 'exit')));
    }
  },
);

test('markers: the turn, and loopback model endpoints other than Clowder AI itself', () => {
  assert.deepEqual(
    parseProcessMarkers(
      'node x.js CAT_CAFE_INVOCATION_ID=early CAT_CAFE_API_URL=http://127.0.0.1:3004 ' +
        'ANTHROPIC_BASE_URL=http://127.0.0.1:3425 OPENAI_BASE_URL=https://api.openai.com/v1 CAT_CAFE_INVOCATION_ID=inv-1',
    ),
    { invocationId: 'inv-1', gatewayPorts: [3425] },
  );
  assert.deepEqual(
    parseProcessMarkers('ANTHROPIC_BASE_URL=http://127.0.0.1:3004/x CAT_CAFE_API_URL=http://127.0.0.1:3004'),
    {
      gatewayPorts: [],
    },
  );
  assert.deepEqual(parseProcessMarkers('gh api /repos/x'), { gatewayPorts: [] });
});

test(
  "macOS, real processes: bytes to a cat's own loopback gateway count; the same port from another cat does not",
  { skip: process.platform !== 'darwin' },
  async () => {
    const sink = net.createServer((socket) => socket.on('data', () => {}).on('error', () => {}));
    sink.listen(0, '127.0.0.1');
    await once(sink, 'listening');
    const port = sink.address().port;
    const sender = (bytes, env) =>
      spawn(
        process.execPath,
        [
          '-e',
          `const c=require('net').connect(${port},'127.0.0.1',()=>c.write(Buffer.alloc(${bytes})));setTimeout(()=>{},30000)`,
        ],
        { env: { ...process.env, ...env }, stdio: 'ignore' },
      );
    const devin = sender(3_000_000, {
      CAT_CAFE_INVOCATION_ID: 'real-devin',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/devin-magpie-3425`,
    });
    const other = sender(2_000_000, { CAT_CAFE_INVOCATION_ID: 'real-other' });
    const meter = new InvocationEgressMeter({
      recentStore: new MemoryEgressRecentStore(),
      notifyAlert: async () => {},
      readProcessTable,
      readMarkers: readProcessMarkers,
      readNettop: (pids) => readNettop(pids, PROXY),
      bindings: new InvocationProcessBindings(),
      intervalMs: 3_600_000,
    });
    const devinTurn = meter.beginTurn({
      invocationId: 'real-devin',
      catId: 'devin-opus55',
      threadId: 't',
      userId: 'u',
    });
    const otherTurn = meter.beginTurn({ invocationId: 'real-other', catId: 'opus55', threadId: 't', userId: 'u' });
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await meter.sample(); // one whole reading; snapshot() alone waits at most 2 s, which a loaded host can exceed
      assert.equal((await devinTurn.snapshot()).txBytes, 3_000_000);
      assert.equal((await otherTurn.snapshot()).txBytes, 0, "a loopback service is not this cat's gateway");
    } finally {
      devinTurn.end();
      otherTurn.end();
      for (const child of [devin, other]) child.kill('SIGKILL');
      await Promise.all([once(devin, 'exit'), once(other, 'exit')]);
      sink.close();
    }
  },
);

test(
  'macOS: the marker reader sees a live child process and returns only the named keys',
  { skip: process.platform !== 'darwin' },
  async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
      env: {
        ...process.env,
        CAT_CAFE_INVOCATION_ID: 'inv-live-reader',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        CAT_CAFE_TEST_SECRET: 'must-not-come-back',
      },
      stdio: 'ignore',
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const markers = await readProcessMarkers([child.pid]);
      assert.deepEqual(markers.get(child.pid), { invocationId: 'inv-live-reader', gatewayPorts: [3425] });
      assert.ok(!JSON.stringify([...markers]).includes('must-not-come-back'));
    } finally {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  },
);

// ── "平时一轮" starts over from turns this meter measured ──────────────────────────────────────────────

test('the usual turn ignores samples recorded before the fix (boot108 read AGY as 0, Claude as 3KB)', async () => {
  const { RedisEgressRecentStore, typicalTxBytes } = await import(
    '../dist/domains/cats/services/agents/invocation/egress/EgressRecentStore.js'
  );
  const lists = new Map();
  const redis = {
    lrange: async (key) => [...(lists.get(key) ?? [])],
    multi() {
      const ops = [];
      const chain = {
        rpush(key, value) {
          ops.push(() => lists.set(key, [...(lists.get(key) ?? []), value]));
          return chain;
        },
        ltrim(key, start) {
          ops.push(() => lists.set(key, (lists.get(key) ?? []).slice(start)));
          return chain;
        },
        async exec() {
          for (const op of ops) op();
        },
      };
      return chain;
    },
  };
  // What boot108's meter left behind, under the key it wrote.
  lists.set(`egress:recent-tx:${Buffer.from('gemini-carbon').toString('base64url')}`, [
    '0',
    '0',
    '0',
    '0',
    '0',
    '956817',
  ]);
  const store = new RedisEgressRecentStore(redis);
  assert.deepEqual(await store.recent('gemini-carbon'), []);
  for (const tx of [9_000_000, 11_000_000, 10_000_000, 12_000_000, 8_000_000]) await store.record('gemini-carbon', tx);
  assert.equal(typicalTxBytes(await store.recent('gemini-carbon')), 10_000_000);
});

// ── Sol6.1 review of #7476 (R1) ─────────────────────────────────────────────────────────────────────

test('R1: a reused pid does not inherit the turn its earlier process was spawned for', async () => {
  const h = host();
  const a = h.begin('A');
  h.add(42, HOST);
  const unbind = h.bindings.bind('A', 42, { fresh: true });
  h.send(42, 'model', '127.0.0.1:7897', 1_000);
  await a.snapshot();
  unbind();
  await h.meter.idle();
  h.exit(42); // exits, and the pid is reused before the next process table
  h.advance(5_000);
  h.add(42, HOST, 'git fetch');
  h.send(42, 'fetch', '127.0.0.1:7897', 300_000_000);
  assert.equal((await a.snapshot()).txBytes, 1_000);
  a.end();
});

test('R1: a reused pid does not inherit a pooled host and hide the new process that carries its turn', async () => {
  const h = host();
  const a = h.begin('A');
  h.add(42, HOST);
  const unbind = h.bindings.bind('A', 42);
  h.send(42, 'keep-alive', '127.0.0.1:7897', 0);
  await a.snapshot();
  unbind();
  await h.meter.idle();
  h.exit(42);
  h.advance(5_000);
  h.add(42, HOST, marker('B'));
  h.send(42, 'model', '127.0.0.1:7897', 3_000_000);
  const b = h.begin('B');
  assert.equal((await b.snapshot()).txBytes, 3_000_000);
  a.end();
  b.end();
});

test('R1: a process found by its marker that a pool takes over while a reading runs is not credited that reading', async () => {
  const h = host();
  h.add(42, HOST, marker('A'));
  const a = h.begin('A');
  const b = h.begin('B');
  h.send(42, 'keep-alive', '127.0.0.1:7897', 0);
  await a.snapshot();
  let started;
  let release;
  const reading = new Promise((resolve) => {
    started = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const plain = h.meter.deps.readNettop;
  let hold = true;
  h.meter.deps.readNettop = async (pids) => {
    if (hold) {
      hold = false;
      started();
      await held;
    }
    return plain(pids);
  };
  const inFlight = h.meter.sample();
  await reading;
  h.bindings.bind('A', 42)(); // a pool acquires and returns it while nettop runs
  h.bindings.bind('B', 42);
  h.send(42, 'keep-alive', '127.0.0.1:7897', 300_000_000);
  release();
  await inFlight;
  assert.equal((await a.snapshot()).txBytes, 0, "B's bytes on the host are never A's");
  a.end();
  b.end();
});

test("R1: a pooled host's own loopback model gateway counts for the turn holding its lease", async () => {
  const h = host();
  h.add(
    42,
    HOST,
    `ANTHROPIC_BASE_URL=http://127.0.0.1:3425 CAT_CAFE_API_URL=http://127.0.0.1:3004`,
    Date.parse('2026-11-25T00:00:00Z'),
  );
  const a = h.begin('A');
  const unbind = h.bindings.bind('A', 42);
  h.send(42, 'gateway', '127.0.0.1:3425', 0);
  await a.snapshot();
  h.send(42, 'gateway', '127.0.0.1:3425', 3_000_000);
  assert.equal((await a.snapshot()).txBytes, 3_000_000);
  unbind();
  a.end();
});

test('R1: the Codex launch for a local API account still tells the meter its model gateway', async () => {
  const { CodexAgentService } = await import('../dist/domains/cats/services/agents/providers/CodexAgentService.js');
  const { fakeL0Compiler } = await import('./helpers/fake-l0-compiler.js');
  const service = new CodexAgentService({ cliCommand: process.execPath, l0CompilerFn: fakeL0Compiler });
  let launch;
  for await (const _ of service.invoke('offline fixture', {
    invocationId: 'r1-codex-local',
    callbackEnv: {
      CAT_CAFE_INVOCATION_ID: 'r1-codex-local',
      CAT_CAFE_API_URL: 'http://127.0.0.1:13122',
      CODEX_AUTH_MODE: 'api_key',
      OPENAI_API_KEY: 'fixture-only',
      OPENAI_BASE_URL: 'http://127.0.0.1:3425/v1',
    },
    spawnCliOverride: async function* (options) {
      launch = options;
      yield { type: 'thread.started', thread_id: 'fixture-local' };
      yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
    },
  })) {
    // drain
  }
  assert.ok(launch?.args.includes('model_providers.custom.base_url="http://127.0.0.1:3425/v1"'));
  const environment = Object.entries(launch.env)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  assert.deepEqual(parseProcessMarkers(environment).gatewayPorts, [3425]);
});

test("R1: a pooled Codex host, with the environment the pool really keeps, counts its model gateway and never Clowder AI's API", async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { prepareCodexHostLaunch } = await import(
    '../dist/domains/cats/services/agents/providers/CodexUnixWebSocketSession.js'
  );
  const { sessionOptions } = await import('./helpers/codex-host-pool-harness.js');
  const home = await mkdtemp(join(tmpdir(), 'f325-pool-env-'));
  const homeApiUrl = 'http://127.0.0.1:3004';
  const homeApi = new URL(homeApiUrl);
  const launchEnv = async (endpoint) =>
    (
      await prepareCodexHostLaunch(
        sessionOptions({
          env: {
            HOME: home,
            CODEX_HOME: home,
            CAT_CAFE_API_URL: homeApiUrl,
            CAT_CAFE_INVOCATION_ID: 'starter',
            CAT_CAFE_MODEL_ENDPOINT: endpoint,
          },
        }),
      )
    ).launch.env;
  const gatewayEnv = await launchEnv('http://127.0.0.1:3425/v1');
  assert.equal(gatewayEnv.CAT_CAFE_API_URL, undefined, 'the pool strips the callback address from its hosts');
  assert.equal(gatewayEnv.CAT_CAFE_INVOCATION_ID, undefined);
  const asText = (env) =>
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');
  for (const [endpoint, env] of [
    ['a local gateway', gatewayEnv],
    // A process told that Clowder AI's API is its model endpoint still never makes its callbacks outbound.
    ['Clowder AI itself', await launchEnv(`${homeApiUrl}/v1`)],
  ]) {
    const h = host({ homePorts: new Set([Number(homeApi.port)]) });
    h.add(42, HOST, asText(env), Date.parse('2026-11-25T00:00:00Z'));
    const a = h.begin('A');
    const unbind = h.bindings.bind('A', 42);
    h.send(42, 'gateway', '127.0.0.1:3425', 0);
    h.send(42, 'callbacks', homeApi.host, 0);
    await a.snapshot();
    h.send(42, 'gateway', '127.0.0.1:3425', 3_000_000);
    h.send(42, 'callbacks', homeApi.host, 900_000);
    const expected = endpoint === 'a local gateway' ? 3_000_000 : 0;
    assert.equal((await a.snapshot()).txBytes, expected, endpoint);
    unbind();
    a.end();
  }
});

// ── Sol6.1 review of #7476 (R2): the whole reading, from requesting the process table to crediting ────────

for (const phase of ['readProcessTable', 'readMarkers']) {
  test(`R2: a pool taking over a marker-owned process during ${phase} does not hand B's upload to A`, async () => {
    const h = host();
    h.add(42, HOST, marker('A'), h.now() - 60_000);
    const a = h.begin('A');
    const b = h.begin('B');
    h.send(42, 'keep-alive', '127.0.0.1:7897', 0);
    if (phase === 'readProcessTable') await h.meter.sample(); // markers read, baseline 0
    let started;
    let release;
    const reached = new Promise((resolve) => {
      started = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const plain = h.meter.deps[phase];
    let hold = true;
    h.meter.deps[phase] = async (...args) => {
      const result = await plain(...args);
      if (hold) {
        hold = false;
        started();
        await held;
      }
      return result;
    };
    const inFlight = h.meter.sample();
    await reached;
    h.bindings.bind('A', 42)(); // a pool acquires it for A and returns it
    h.bindings.bind('B', 42);
    h.send(42, 'keep-alive', '127.0.0.1:7897', 300_000_000);
    release();
    await inFlight;
    await h.meter.idle();
    const egress = await a.snapshot();
    assert.equal(egress.txBytes ?? 0, 0, JSON.stringify(egress));
    a.end();
    b.end();
  });
}
