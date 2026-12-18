import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpProcessPool } from '../../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { ContextEpochOwner } from '../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { nativeSessionControlRoutes } from '../../dist/routes/native-session-control-routes.js';

// The only simulated boundary is the ACP wire. Cancellation, sealing, leases,
// provider service, HTTP handler, epochs and session journal are production code.
async function fixture({ multiplexing, usage = false, stallCompact = false }) {
  const sessionId = 'native-original',
    trace = [],
    clients = [],
    timers = new Set();
  const pool = new AcpProcessPool(
    { maxLiveProcesses: 2 },
    {
      supportsMultiplexing: multiplexing,
      rejectActiveSessionLease: true,
    },
    () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        killed: false,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill() {
          this.killed = true;
          this.emit('exit', 0, null);
          this.stdout.end();
          this.stderr.end();
          return true;
        },
      });
      const send = (message) => {
        if (!child.killed) child.stdout.write(`${JSON.stringify(message)}\n`);
      };
      child.stdin.on('data', (chunk) => {
        for (const line of chunk.toString().trim().split('\n')) {
          const request = JSON.parse(line);
          trace.push(request);
          if (request.method === 'session/cancel') continue; // Provider remains alive after local cancel.
          if (request.method === 'session/prompt') {
            const text = request.params.prompt.map((part) => part.text ?? '').join('');
            if (text === '/compact' && stallCompact) continue;
            const reply = () => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: {
                      type: 'text',
                      text:
                        text === '/compact'
                          ? 'Compaction completed.\nMessages: 10 → 2'
                          : text === '/context'
                            ? 'Budget: 100 / 1,000 tokens'
                            : 'continued in original session',
                    },
                  },
                },
              });
              if (usage)
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId,
                    update: {
                      sessionUpdate: 'usage_update',
                      used: 100,
                      size: 1000,
                    },
                  },
                });
              send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } });
            };
            if (text === '/context') {
              const timer = setTimeout(() => {
                timers.delete(timer);
                reply();
              }, 250);
              timers.add(timer);
            } else setImmediate(reply);
          } else {
            setImmediate(() =>
              send({
                jsonrpc: '2.0',
                id: request.id,
                result:
                  request.method === 'initialize'
                    ? {
                        protocolVersion: 1,
                        agentInfo: { name: 'mcode-fixture', version: '0.8.8' },
                        agentCapabilities: { loadSession: true },
                      }
                    : { sessionId },
              }),
            );
          }
        }
      });
      const client = new AcpClient({ command: 'mcode-fixture', args: [], cwd: '/tmp', spawnFn: () => child });
      clients.push(client);
      return client;
    },
  );
  const key = { projectPath: '/tmp', providerProfile: 'isolated-mcode' };
  const service = new AcpAgentService({
    catId: 'mcode-test',
    pool,
    poolKey: key,
    projectRoot: '/tmp',
    mcpSupport: false,
    nativeCompaction: 'minimax_code',
  });
  const compact = service.requestNativeCompaction;
  service.requestNativeCompaction = (input) => compact({ ...input, timeoutMs: 100 });
  const registry = new AgentRegistry();
  registry.register('mcode-test', service);
  const store = new SessionChainStore();
  const record = store.create({
    catId: 'mcode-test',
    threadId: 'isolated-thread',
    userId: 'owner',
    cliSessionId: sessionId,
    compressionCount: 0,
  });
  const epoch = new ContextEpochOwner(new InMemoryContextEpochStore());
  await epoch.resolve({
    catId: 'mcode-test',
    threadId: 'isolated-thread',
    userId: 'owner',
    disposition: {
      state: 'fresh',
      reason: 'no_prior_session',
      evidenceRef: 'fixture:start',
      runtimeSessionId: sessionId,
    },
  });
  const app = Fastify();
  await app.register(nativeSessionControlRoutes, {
    enabled: true,
    agentRegistry: registry,
    sessionChainStore: store,
    contextEpochOwner: epoch,
    threadStore: { get: async () => ({ id: 'isolated-thread', createdBy: 'owner' }) },
    deliveryCursorStore: { getCursor: async () => 'cursor', getSeenCursor: async () => 'cursor' },
  });
  return {
    app,
    service,
    pool,
    key,
    store,
    record,
    trace,
    clients,
    sessionId,
    control: () =>
      app.inject({
        method: 'POST',
        url: '/api/threads/isolated-thread/sessions/mcode-test/compact-native',
        headers: { 'x-cat-cafe-user': 'owner' },
        payload: { sessionId },
      }),
    async close() {
      for (const timer of timers) clearTimeout(timer);
      await app.close();
      await pool.closeAll();
    },
  };
}

for (const multiplexing of [false, true]) {
  for (const usage of [false, true]) {
    test(`${multiplexing ? 'multiplex' : 'single'} real ACP client: compact with ${usage ? 'native usage' : 'missing usage and stalled optional read'} continues the original native session`, async (t) => {
      const f = await fixture({ multiplexing, usage });
      t.after(() => f.close());
      const response = await f.control();
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().outcome, 'observed');
      if (!usage) assert.equal(response.json().contextUsageStatus, 'unavailable');
      assert.equal(f.store.get(f.record.id).compressionCount, 1);
      const messages = [];
      for await (const message of f.service.invoke('continue', { sessionId: f.sessionId })) messages.push(message);
      assert.deepEqual(
        messages.filter((message) => message.type === 'error'),
        [],
        'successful compact must preserve continuation',
      );
      assert.equal(messages.find((message) => message.type === 'session_init')?.sessionId, f.sessionId);
      const prompts = f.trace.filter((request) => request.method === 'session/prompt');
      assert.deepEqual(
        prompts.map((request) => request.params.sessionId),
        [f.sessionId, f.sessionId],
      );
      assert.equal(prompts.at(-1).params.prompt[0].text, 'continue');
      assert.equal(
        f.trace.some((request) => request.method === 'session/new' || request.method === 'session/cancel'),
        false,
      );
      assert.equal(
        f.clients.every((client) => client.isSessionSafeForReuse(f.sessionId)),
        true,
      );
      if (usage) assert.equal(f.store.get(f.record.id).contextHealth.usedTokens, 100);
    });
  }
  test(`${multiplexing ? 'multiplex' : 'single'} real ACP client: actual compact timeout still cancels and seals unsafe original session`, async (t) => {
    const f = await fixture({ multiplexing, stallCompact: true });
    t.after(() => f.close());
    const response = await f.control();
    assert.equal(response.statusCode, 502);
    assert.equal(f.store.get(f.record.id).compressionCount, 0);
    assert.ok(f.trace.some((request) => request.method === 'session/cancel'));
    const lease = await f.pool.acquire(f.key, { sessionId: f.sessionId });
    assert.equal(
      lease.canResumeRequestedSession,
      false,
      'cancellation safety cannot be disabled to fix optional metadata',
    );
    lease.release();
  });
}
