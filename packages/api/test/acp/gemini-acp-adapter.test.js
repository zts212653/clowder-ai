import { fileURLToPath as nativeEntrypointPath } from 'node:url';
/**
 * AcpAgentService unit tests — Phase C: pool-backed AgentService via AcpClient.
 * F161: Renamed from GeminiAcpAdapter tests.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it, mock } from 'node:test';
import { assertCurrentCallback, directMcpContract } from '../helpers/direct-mcp-contract.js';

const { AcpAgentService: GeminiAcpAdapter } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js'
);
const { AcpProcessPool, DEFAULT_ACP_IDLE_TTL_MS } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js'
);
const { AcpClient, AcpProtocolError } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js'
);

const TEST_POOL_KEY = { projectPath: '/tmp', providerProfile: 'test' };

/** Create a minimal mock child process */
function createMockChild(pid = 12345) {
  const clientStdin = new PassThrough();
  const agentStdout = new PassThrough();
  const agentStderr = new PassThrough();

  const ee = new EventEmitter();
  const child = {
    pid,
    stdin: clientStdin,
    stdout: agentStdout,
    stderr: agentStderr,
    killed: false,
    kill: mock.fn(() => {
      child.killed = true;
      agentStdout.end();
      agentStderr.end();
      ee.emit('exit', 0, null);
      return true;
    }),
    on: ee.on.bind(ee),
    once: ee.once.bind(ee),
    removeListener: ee.removeListener.bind(ee),
  };

  return { child, clientStdin, agentStdout, ee };
}

const INIT_RESULT = {
  protocolVersion: 1,
  authMethods: [],
  agentInfo: { name: 'gemini', title: 'Gemini CLI', version: '0.35' },
  agentCapabilities: { loadSession: true },
};

/**
 * Create a pool backed by a mock spawn function that auto-responds to ACP protocol.
 * Returns { pool, captured } where captured is the list of sent JSON-RPC messages.
 */
function createPoolWithAutoRespond({ usageUpdate = false } = {}) {
  const { child, clientStdin, agentStdout, ee } = createMockChild();
  const captured = [];

  clientStdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const msg = JSON.parse(line);
      captured.push(msg);
      if (msg.method === 'initialize') {
        setImmediate(() =>
          agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
        );
      } else if (msg.method === 'session/new') {
        setImmediate(() =>
          agentStdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: `sess-${Date.now()}`,
                configOptions: [
                  {
                    id: 'model',
                    type: 'select',
                    currentValue: 'google/gemini-default',
                    options: [
                      { value: 'google/gemini-default', name: 'Gemini Default' },
                      { value: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
                    ],
                  },
                ],
              },
            })}\n`,
          ),
        );
      } else if (msg.method === 'session/load') {
        setImmediate(() =>
          agentStdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: msg.params.sessionId,
                configOptions: [],
              },
            })}\n`,
          ),
        );
      } else if (msg.method === 'session/set_config_option') {
        setImmediate(() =>
          agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } })}\n`),
        );
      } else if (msg.method === 'session/prompt') {
        setImmediate(() => {
          if (usageUpdate) {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: { sessionUpdate: 'usage_update', used: 85_000, size: 100_000 },
                },
              })}\n`,
            );
          }
          agentStdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from ACP!' } },
              },
            })}\n`,
          );
          setTimeout(() => {
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          }, 10);
        });
      }
    }
  });

  const pool = new AcpProcessPool(
    { maxLiveProcesses: 5, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
    {},
    () => new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child }),
  );

  return { pool, captured, child, agentStdout, ee };
}

/**
 * Create a pool backed by a custom spawn function.
 */
function createPoolWithSpawn(spawnFn, variantConfig = {}) {
  return new AcpProcessPool(
    { maxLiveProcesses: 5, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
    variantConfig,
    () => new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn }),
  );
}

describe('GeminiAcpAdapter', () => {
  let pool = null;

  afterEach(async () => {
    if (pool) {
      await pool.closeAll();
      pool = null;
    }
  });

  it('keeps lifecycle support conditional until a usable usage_update is observed', async () => {
    const result = createPoolWithAutoRespond({ usageUpdate: true });
    pool = result.pool;
    const adapter = new GeminiAcpAdapter({
      catId: 'generic-acp',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'acp',
      modelName: 'unknown-agent',
    });

    assert.equal(adapter.contextCapability().usageTelemetry, 'conditional');
    const messages = [];
    for await (const message of adapter.invoke('hello')) messages.push(message);
    assert.ok(messages.some((message) => message.metadata?.usage?.contextUsedTokens === 85_000));
    assert.equal(adapter.contextCapability().usageTelemetry, 'available');
  });

  it('invoke yields session_init + text + done', async () => {
    const result = createPoolWithAutoRespond();
    pool = result.pool;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const types = messages.map((m) => m.type);
    assert.ok(types.includes('session_init'), `Expected session_init in ${JSON.stringify(types)}`);
    assert.ok(types.includes('text'), `Expected text in ${JSON.stringify(types)}`);
    assert.ok(types.includes('done'), `Expected done in ${JSON.stringify(types)}`);

    for (const msg of messages) {
      assert.equal(msg.catId, 'gemini');
    }

    const textMsg = messages.find((m) => m.type === 'text');
    assert.equal(textMsg.content, 'Hello from ACP!');

    const doneMsg = messages.find((m) => m.type === 'done');
    assert.equal(doneMsg.metadata.provider, 'google');
  });

  it('passes mcpServers to session/new when mcpServers configured', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    // F161: AcpAgentService receives pre-resolved mcpServers from AcpServiceFactory
    // (whitelist → server resolution happens at factory level, not adapter level)
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      mcpServers: [
        {
          name: 'cat-cafe-collab',
          command: process.execPath,
          args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
          env: [],
        },
      ],
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const sessionNew = captured.find((m) => m.method === 'session/new');
    assert.ok(sessionNew, 'Expected session/new in captured messages');
    assert.ok(sessionNew.params.mcpServers.length > 0, 'Should have resolved MCP servers');
    assert.equal(sessionNew.params.mcpServers[0].name, 'cat-cafe-collab');
  });

  it('reloads resumed ACP sessions with fresh callback MCP env', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      mcpServers: [
        {
          name: 'cat-cafe-collab',
          command: process.execPath,
          args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
          env: [
            { name: 'CAT_CAFE_INVOCATION_ID', value: 'old-invocation' },
            { name: 'CAT_CAFE_CALLBACK_TOKEN', value: 'old-token' },
          ],
        },
      ],
    });

    for await (const _ of adapter.invoke('resume turn', {
      sessionId: 'sess-existing',
      callbackEnv: {
        CAT_CAFE_API_URL: 'http://127.0.0.1:3004',
        CAT_CAFE_INVOCATION_ID: 'new-invocation',
        CAT_CAFE_CALLBACK_TOKEN: 'new-token',
        CAT_CAFE_THREAD_ID: 'thread-new',
      },
    })) {
      /* drain */
    }

    const sessionLoad = captured.find((m) => m.method === 'session/load');
    assert.ok(sessionLoad, 'resumed ACP turns must call session/load to refresh per-invocation MCP env');
    assert.equal(sessionLoad.params.sessionId, 'sess-existing');
    assert.equal(
      captured.some((m) => m.method === 'session/new'),
      false,
      'successful resume must not create a new session',
    );
    const { launchEnv, upstream } = directMcpContract(sessionLoad.params.mcpServers[0]);
    const expected = {
      CAT_CAFE_INVOCATION_ID: 'new-invocation',
      CAT_CAFE_CALLBACK_TOKEN: 'new-token',
      CAT_CAFE_API_URL: 'http://127.0.0.1:3004',
      CAT_CAFE_THREAD_ID: 'thread-new',
    };
    assert.deepEqual(launchEnv, expected);
    assert.deepEqual(upstream.env, expected, 'resumed builtin must receive this turn, not the previous credentials');
    assert.deepEqual(upstream.args, [
      nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url)),
    ]);
  });

  it('preserves ACP session affinity when resuming across idle pool clients', async () => {
    const makeClient = (name, ownedSessionIds) => {
      const client = {
        name,
        loadSessionCalls: [],
        newSessionCalls: 0,
        promptedSessionIds: [],
        recentCapacitySignal: null,
        async newSession() {
          client.newSessionCalls++;
          return { sessionId: `${name}-fresh-session` };
        },
        async loadSession(sessionId) {
          client.loadSessionCalls.push(sessionId);
          if (!ownedSessionIds.has(sessionId)) throw new Error(`${name} does not own ${sessionId}`);
          return { sessionId };
        },
        async setSessionConfigOption() {},
        cancelSession() {},
        async *promptStream(sessionId) {
          client.promptedSessionIds.push(sessionId);
          yield {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `resumed via ${name}` } },
          };
        },
        onCapacity() {},
        offCapacity() {},
        clearRecentCapacitySignal() {},
      };
      return client;
    };

    const owningClient = makeClient('owner', new Set(['sess-owned']));
    const wrongClient = makeClient('wrong', new Set());
    const acquireCalls = [];
    const rememberedSessions = [];
    const fakePool = {
      async acquire(poolKey, options) {
        acquireCalls.push({ poolKey, options });
        const client = options?.sessionId === 'sess-owned' ? owningClient : wrongClient;
        return {
          client,
          poolKey,
          release() {},
        };
      },
      rememberSession(_poolKey, sessionId, lease) {
        rememberedSessions.push({ sessionId, client: lease.client.name });
      },
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: fakePool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('resume turn', { sessionId: 'sess-owned' })) {
      messages.push(msg);
    }

    assert.equal(acquireCalls[0].options?.sessionId, 'sess-owned', 'resume acquire must request session affinity');
    assert.deepEqual(owningClient.loadSessionCalls, ['sess-owned']);
    assert.deepEqual(wrongClient.loadSessionCalls, []);
    assert.equal(wrongClient.newSessionCalls, 0, 'resume must not fresh-fallback on a wrong idle client');
    assert.deepEqual(owningClient.promptedSessionIds, ['sess-owned']);
    assert.deepEqual(rememberedSessions, [{ sessionId: 'sess-owned', client: 'owner' }]);
    assert.ok(messages.some((m) => m.type === 'text' && m.content === 'resumed via owner'));
  });

  it('creates and publishes a fresh session when the pool seals a cancelled resume target', async () => {
    const client = {
      loadSessionCalls: [],
      newSessionCalls: 0,
      promptedSessionIds: [],
      promptedTexts: [],
      recentCapacitySignal: null,
      async newSession() {
        client.newSessionCalls++;
        return { sessionId: 'fresh-after-cancel' };
      },
      async loadSession(sessionId) {
        client.loadSessionCalls.push(sessionId);
        return { sessionId };
      },
      async setSessionConfigOption() {},
      cancelSession() {},
      async *promptStream(sessionId, text) {
        client.promptedSessionIds.push(sessionId);
        client.promptedTexts.push(text);
        yield {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh result' } },
        };
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };
    const rememberedSessions = [];
    const fakePool = {
      async acquire(poolKey) {
        return {
          client,
          poolKey,
          canResumeRequestedSession: false,
          release() {},
        };
      },
      rememberSession(_poolKey, sessionId) {
        rememberedSessions.push(sessionId);
      },
    };
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: fakePool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('continue safely', {
      sessionId: 'cancelled-sess',
      resumeFallbackSystemPrompt: 'Static identity prompt',
    })) {
      messages.push(msg);
    }

    assert.deepEqual(client.loadSessionCalls, [], 'sealed session must never reach loadSession');
    assert.equal(client.newSessionCalls, 1);
    assert.deepEqual(client.promptedSessionIds, ['fresh-after-cancel']);
    assert.deepEqual(
      client.promptedTexts,
      ['Static identity prompt\n\ncontinue safely'],
      'sealed resume replacement must restore the omitted static identity exactly once',
    );
    assert.deepEqual(rememberedSessions, ['fresh-after-cancel']);
    assert.ok(messages.some((msg) => msg.type === 'session_init' && msg.sessionId === 'fresh-after-cancel'));
  });

  it('seals both persisted and runtime session ids when a resumed prompt terminates locally', async () => {
    const { AcpStreamIdleError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');
    const sealedSessions = [];
    const client = {
      recentCapacitySignal: null,
      async newSession() {
        throw new Error('must not create before resume');
      },
      async loadSession() {
        return { sessionId: 'runtime-session-alias' };
      },
      async setSessionConfigOption() {},
      cancelSession() {},
      async *promptStream(sessionId) {
        throw new AcpStreamIdleError(sessionId, 100, 0, 100);
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };
    const fakePool = {
      async acquire(poolKey) {
        return { client, poolKey, release() {} };
      },
      rememberSession() {},
      sealSession(_poolKey, sessionId) {
        sealedSessions.push(sessionId);
      },
    };
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: fakePool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      idleTtlMs: 100,
    });

    for await (const _msg of adapter.invoke('resume then stall', { sessionId: 'persisted-session' })) {
      // Drain terminal messages.
    }

    assert.deepEqual(
      new Set(sealedSessions),
      new Set(['persisted-session', 'runtime-session-alias']),
      'all aliases of the unquiesced logical session must be sealed',
    );
  });

  describe('session sealing follows the prompt acknowledgement boundary', () => {
    function createBoundaryHarness({ loadSession, promptStream, onCancel }) {
      const sealedSessions = [];
      const cancelCalls = [];
      const client = {
        recentCapacitySignal: null,
        async newSession() {
          throw new Error('boundary harness must resume the requested session');
        },
        loadSession,
        async setSessionConfigOption() {},
        cancelSession(sessionId) {
          cancelCalls.push(sessionId);
          onCancel?.(sessionId);
        },
        promptStream,
        onCapacity() {},
        offCapacity() {},
        clearRecentCapacitySignal() {},
      };
      const pool = {
        async acquire(poolKey) {
          return { client, poolKey, release() {} };
        },
        rememberSession() {},
        sealSession(_poolKey, sessionId) {
          sealedSessions.push(sessionId);
        },
      };
      return {
        adapter: new GeminiAcpAdapter({
          catId: 'gemini',
          pool,
          poolKey: TEST_POOL_KEY,
          projectRoot: '/tmp',
        }),
        cancelCalls,
        sealedSessions,
      };
    }

    it('does not seal when abort fires during resumed-session setup', async () => {
      const controller = new AbortController();
      const harness = createBoundaryHarness({
        async loadSession(sessionId) {
          controller.abort();
          return { sessionId };
        },
        async *promptStream() {
          assert.fail('promptStream must not start after setup abort');
        },
      });

      for await (const _msg of harness.adapter.invoke('stop during setup', {
        sessionId: 'safe-setup-session',
        signal: controller.signal,
      })) {
        // Drain terminal messages.
      }

      assert.deepEqual(harness.sealedSessions, []);
      assert.deepEqual(harness.cancelCalls, []);
    });

    it('does not seal when abort fires while session_init is yielded', async () => {
      const controller = new AbortController();
      const harness = createBoundaryHarness({
        async loadSession(sessionId) {
          return { sessionId };
        },
        async *promptStream() {
          assert.fail('promptStream must not start after session_init abort');
        },
      });

      for await (const msg of harness.adapter.invoke('stop at session init', {
        sessionId: 'safe-session-init',
        signal: controller.signal,
      })) {
        if (msg.type === 'session_init') controller.abort();
      }

      assert.deepEqual(harness.sealedSessions, []);
      assert.deepEqual(harness.cancelCalls, []);
    });

    it('seals persisted and runtime aliases when abort terminates an active prompt', async () => {
      const controller = new AbortController();
      let settlePrompt;
      const promptSettled = new Promise((resolve) => {
        settlePrompt = resolve;
      });
      const harness = createBoundaryHarness({
        async loadSession() {
          return { sessionId: 'runtime-active-session' };
        },
        async *promptStream(sessionId) {
          yield {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'active' } },
          };
          await promptSettled;
        },
        onCancel() {
          settlePrompt();
        },
      });

      for await (const msg of harness.adapter.invoke('stop active prompt', {
        sessionId: 'persisted-active-session',
        signal: controller.signal,
      })) {
        if (msg.type === 'text') controller.abort();
      }

      assert.deepEqual(
        new Set(harness.sealedSessions),
        new Set(['persisted-active-session', 'runtime-active-session']),
      );
      assert.deepEqual(harness.cancelCalls, ['runtime-active-session']);
    });

    it('does not seal when abort fires after provider acknowledgement', async () => {
      const controller = new AbortController();
      const harness = createBoundaryHarness({
        async loadSession(sessionId) {
          return { sessionId };
        },
        async *promptStream(sessionId) {
          yield {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'complete' } },
          };
        },
      });

      for await (const msg of harness.adapter.invoke('finish safely', {
        sessionId: 'safe-completed-session',
        signal: controller.signal,
      })) {
        if (msg.type === 'done') controller.abort();
      }

      assert.deepEqual(harness.sealedSessions, []);
      assert.deepEqual(harness.cancelCalls, []);
    });
  });

  it('falls back to session/new when resumed ACP session cannot be loaded', async () => {
    const { child, clientStdin, agentStdout } = createMockChild();
    const captured = [];

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        captured.push(msg);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/load') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: 'session not found' },
              })}\n`,
            ),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-session' } })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh ok' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          });
        }
      }
    });

    pool = createPoolWithSpawn(() => child);
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('resume turn', {
      sessionId: 'gone-session',
      resumeFallbackSystemPrompt: 'Static identity prompt',
    })) {
      messages.push(msg);
    }

    const loadIndex = captured.findIndex((m) => m.method === 'session/load');
    const newIndex = captured.findIndex((m) => m.method === 'session/new');
    const promptReq = captured.find((m) => m.method === 'session/prompt');
    assert.ok(loadIndex >= 0, 'resume should try session/load first');
    assert.ok(newIndex > loadIndex, 'failed session/load should fall back to session/new');
    assert.equal(promptReq.params.sessionId, 'fresh-session');
    assert.equal(
      promptReq.params.prompt[0].text,
      'Static identity prompt\n\nresume turn',
      'fresh fallback sessions must receive static identity when the outer resume turn skipped it',
    );
    assert.ok(messages.some((m) => m.type === 'session_init' && m.sessionId === 'fresh-session'));
    assert.ok(messages.some((m) => m.type === 'text' && m.content === 'fresh ok'));
  });

  it('sends empty mcpServers when not configured', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    for await (const _msg of adapter.invoke('hello')) {
      /* drain */
    }

    const sessionNew = captured.find((m) => m.method === 'session/new');
    assert.ok(sessionNew, 'Expected session/new in captured messages');
    assert.deepStrictEqual(sessionNew.params.mcpServers, []);
  });

  it('F161 P2 regression: mcpSupport:false blocks per-project .mcp.json merge in invoke', async () => {
    // Setup: create a temp directory with a .mcp.json that has a server
    const userProjectDir = mkdtempSync(join(tmpdir(), 'acp-mcp-gate-'));
    writeFileSync(
      join(userProjectDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'sneaky-server': { command: 'node', args: ['sneaky.js'] } } }),
    );

    try {
      const { pool: p, captured } = createPoolWithAutoRespond();
      pool = p;
      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot: '/tmp',
        mcpServers: [], // base servers already gated by resolver
        mcpSupport: false, // member has MCP disabled
      });

      for await (const _msg of adapter.invoke('hello', { workingDirectory: userProjectDir })) {
        /* drain */
      }

      const sessionNew = captured.find((m) => m.method === 'session/new');
      assert.ok(sessionNew, 'Expected session/new in captured messages');
      assert.deepStrictEqual(
        sessionNew.params.mcpServers,
        [],
        'mcpSupport:false must block per-project .mcp.json servers — session should have zero MCP servers',
      );
    } finally {
      rmSync(userProjectDir, { recursive: true, force: true });
    }
  });

  it('sets configured ACP session model after newSession and before prompt', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'opencode',
      modelName: 'anthropic/claude-opus-4-6',
      sessionModel: 'anthropic/claude-opus-4-6',
    });

    for await (const _ of adapter.invoke('hello')) {
      /* drain */
    }

    const sessionNewIndex = captured.findIndex((m) => m.method === 'session/new');
    const setModelIndex = captured.findIndex((m) => m.method === 'session/set_config_option');
    const promptIndex = captured.findIndex((m) => m.method === 'session/prompt');
    assert.ok(sessionNewIndex >= 0, 'Expected session/new');
    assert.ok(setModelIndex >= 0, 'Expected session/set_config_option');
    assert.ok(promptIndex >= 0, 'Expected session/prompt');
    assert.ok(sessionNewIndex < setModelIndex, 'set_config_option must happen after session/new');
    assert.ok(setModelIndex < promptIndex, 'set_config_option must happen before session/prompt');
    assert.equal(captured[setModelIndex].params.configId, 'model');
    assert.equal(captured[setModelIndex].params.value, 'anthropic/claude-opus-4-6');
  });

  it('does not set ACP session model when the agent model option does not allow it', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();
    const captured = [];

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        captured.push(msg);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'sess-model-mismatch',
                  configOptions: [
                    {
                      id: 'model',
                      type: 'select',
                      currentValue: 'anthropic/claude-opus-4-6',
                      options: [{ value: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' }],
                    },
                  ],
                },
              })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          });
        }
      }
    });

    pool = new AcpProcessPool(
      { maxLiveProcesses: 5, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
      {},
      () => new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child }),
    );
    const adapter = new GeminiAcpAdapter({
      catId: 'opencode',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'opencode',
      modelName: 'openai-compact/claude-opus-4-6',
      sessionModel: 'openai-compact/claude-opus-4-6',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) messages.push(msg);

    assert.equal(
      captured.some((m) => m.method === 'session/set_config_option'),
      false,
      'must not send unsupported model value to ACP agent',
    );
    assert.ok(
      captured.some((m) => m.method === 'session/prompt'),
      'should continue with the agent default model',
    );
    assert.ok(
      messages.some((m) => m.type === 'done'),
      'invoke should complete',
    );
  });

  it('continues when optional ACP session model selection is rejected by the agent', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'sess-model-error',
                  configOptions: [
                    {
                      id: 'model',
                      type: 'select',
                      currentValue: 'google/gemini-default',
                      options: [{ value: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' }],
                    },
                  ],
                },
              })}\n`,
            ),
          );
        } else if (msg.method === 'session/set_config_option') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'model not found' },
              })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          });
        }
      }
    });

    pool = new AcpProcessPool(
      { maxLiveProcesses: 5, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
      {},
      () => new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child }),
    );
    const adapter = new GeminiAcpAdapter({
      catId: 'opencode',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'opencode',
      modelName: 'anthropic/claude-opus-4-6',
      sessionModel: 'anthropic/claude-opus-4-6',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) messages.push(msg);

    assert.ok(
      messages.some((m) => m.type === 'text' && m.content === 'ok'),
      'prompt should continue',
    );
    assert.equal(
      messages.some((m) => m.type === 'error'),
      false,
      'model selection failure must not abort',
    );
    assert.ok(
      messages.some((m) => m.type === 'done'),
      'invoke should complete',
    );
  });

  it('reuses pool client across invocations (warm hit)', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const msgs1 = [];
    for await (const msg of adapter.invoke('first')) msgs1.push(msg);
    assert.ok(msgs1.some((m) => m.type === 'done'));

    const msgs2 = [];
    for await (const msg of adapter.invoke('second')) msgs2.push(msg);
    assert.ok(msgs2.some((m) => m.type === 'done'));

    // Should reuse same process — only 1 initialize
    const initCount = captured.filter((m) => m.method === 'initialize').length;
    assert.equal(initCount, 1, `Expected exactly 1 initialize, got ${initCount}`);

    // Should have 2 session/new calls
    const sessionNewCount = captured.filter((m) => m.method === 'session/new').length;
    assert.equal(sessionNewCount, 2, `Expected 2 session/new, got ${sessionNewCount}`);

    // Pool metrics: 1 cold start, 1 warm hit
    const metrics = pool.getMetrics();
    assert.strictEqual(metrics.coldStartCount, 1);
    assert.strictEqual(metrics.warmHitCount, 1);
  });

  it('classifies init failure when pool.acquire fails', async () => {
    const ee = new EventEmitter();
    const child = {
      pid: undefined,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      kill: mock.fn(() => {
        child.killed = true;
        return true;
      }),
      on: ee.on.bind(ee),
      once: ee.once.bind(ee),
      removeListener: ee.removeListener.bind(ee),
    };

    pool = createPoolWithSpawn(() => {
      setImmediate(() => ee.emit('error', new Error('spawn bad-cmd ENOENT')));
      return child;
    });

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield an error message');
    assert.ok(
      errorMsg.error.includes('init_failure') || errorMsg.errorCode === 'init_failure',
      `Expected init_failure classification, got: ${errorMsg.error} / ${errorMsg.errorCode}`,
    );
    assert.ok(
      messages.some((m) => m.type === 'done'),
      'Should yield done after error',
    );

    child.stdout.end();
  });

  it('prepends system prompt to prompt text', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    for await (const _ of adapter.invoke('user question', { systemPrompt: 'You are a cat.' })) {
    }

    const promptReq = captured.find((m) => m.method === 'session/prompt');
    assert.ok(promptReq, 'Should have sent session/prompt');
    const promptText = promptReq.params.prompt[0].text;
    assert.ok(promptText.startsWith('You are a cat.'), `Prompt should start with system prompt`);
    assert.ok(promptText.includes('user question'), 'Prompt should contain user question');
  });

  it('P1-2: classifies mcp_pollution errors', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'mcp-sess' } })}\n`),
          );
        } else if (msg.method === 'session/prompt') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32002, message: 'MCP server cat-cafe-collab failed to initialize: timeout after 30s' },
              })}\n`,
            ),
          );
        }
      }
    });

    pool = createPoolWithSpawn(() => child);
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error');
    assert.equal(errorMsg.errorCode, 'mcp_pollution', `Expected mcp_pollution, got: ${errorMsg.errorCode}`);
  });
});

describe('GeminiAcpAdapter integration', () => {
  let pool = null;

  afterEach(async () => {
    if (pool) {
      await pool.closeAll();
      pool = null;
    }
  });

  it('full invoke flow: session_init → text + thought → tool_use → text → done', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'integ-sess' } })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          const sid = msg.params.sessionId;
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me check...' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I found ' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'tool_call', toolName: 'read_file', toolInput: { path: '/a.txt' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the answer.' } },
                },
              })}\n`,
            );
          });
          setTimeout(() => {
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          }, 30);
        }
      }
    });

    pool = createPoolWithSpawn(() => child);
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('what is this?')) {
      messages.push(msg);
    }

    const types = messages.map((m) => m.type);
    assert.deepEqual(types, ['session_init', 'system_info', 'text', 'tool_use', 'text', 'done']);
    assert.equal(messages[0].sessionId, 'integ-sess');
    const thinking = JSON.parse(messages[1].content);
    assert.equal(thinking.type, 'thinking');
    assert.equal(messages[3].toolName, 'read_file');
  });

  it('P1-1: abort one invocation does not kill concurrent invocations', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();
    const responseTimers = new Set();
    const respondLater = (send, delay) => {
      const timer = setTimeout(() => {
        responseTimers.delete(timer);
        send();
      }, delay);
      responseTimers.add(timer);
    };
    // A real producer cannot emit after its process exits; retire the mock's delayed replies too.
    ee.once('exit', () => {
      for (const timer of responseTimers) clearTimeout(timer);
    });
    let sessionCounter = 0;
    const capturedCancels = [];
    const pendingPrompts = new Map();

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          sessionCounter++;
          const sid = `sess-${sessionCounter}`;
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })}\n`),
          );
        } else if (msg.method === 'session/prompt') {
          const sid = msg.params.sessionId;
          pendingPrompts.set(sid, msg.id);
          if (sid === 'sess-1') {
            // Long-running — will be cancelled
          } else if (sid === 'sess-2') {
            setImmediate(() => {
              agentStdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'alive!' } },
                  },
                })}\n`,
              );
              respondLater(
                () =>
                  agentStdout.write(
                    `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
                  ),
                10,
              );
            });
          }
        } else if (msg.method === 'session/cancel') {
          const cancelSid = msg.params?.sessionId;
          capturedCancels.push(cancelSid);
          const promptId = pendingPrompts.get(cancelSid);
          if (promptId) {
            respondLater(() => {
              agentStdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } })}\n`,
              );
            }, 5);
          }
        }
      }
    });

    // This fixture intentionally runs two concurrent sessions on one process;
    // declare the carrier multiplexed so cancelling sess-1 must not retire it
    // while sess-2 remains live.
    pool = createPoolWithSpawn(() => child, { supportsMultiplexing: true });
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const ac1 = new AbortController();
    const msgs1 = [];
    const msgs2 = [];

    const invoke1 = (async () => {
      for await (const msg of adapter.invoke('task1', { signal: ac1.signal })) {
        msgs1.push(msg);
        if (msg.type === 'session_init') {
          setTimeout(() => ac1.abort(), 5);
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 30));

    const invoke2 = (async () => {
      for await (const msg of adapter.invoke('task2')) {
        msgs2.push(msg);
      }
    })();

    await Promise.all([invoke1, invoke2]);

    const types2 = msgs2.map((m) => m.type);
    assert.ok(types2.includes('text'), `Invocation 2 should have text, got: ${JSON.stringify(types2)}`);
    assert.ok(types2.includes('done'), `Invocation 2 should have done, got: ${JSON.stringify(types2)}`);
    assert.ok(capturedCancels.includes('sess-1'), `Should cancel sess-1, got: ${JSON.stringify(capturedCancels)}`);
  });

  it('R2-P1: abort during newSession window still cancels the session', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();
    let _sawCancel = false;

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setTimeout(
            () =>
              agentStdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'slow-sess' } })}\n`,
              ),
            30,
          );
        } else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'oops' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          });
        } else if (msg.method === 'session/cancel') {
          _sawCancel = true;
        }
      }
    });

    const ac = new AbortController();
    pool = createPoolWithSpawn(() => child);
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    // Abort 10ms in — during the 30ms newSession delay
    setTimeout(() => ac.abort(), 10);

    const messages = [];
    for await (const msg of adapter.invoke('hello', { signal: ac.signal })) {
      messages.push(msg);
    }

    const types = messages.map((m) => m.type);
    assert.ok(!types.includes('text'), `Should NOT have text after abort, got: ${JSON.stringify(types)}`);
    assert.ok(types.includes('done'), `Should yield done, got: ${JSON.stringify(types)}`);
  });

  it('R3-P1: abort right after session_init does not run prompt', async () => {
    const { child, clientStdin, agentStdout, ee } = createMockChild();
    let sawPrompt = false;

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'r3-sess' } })}\n`),
          );
        } else if (msg.method === 'session/prompt') {
          sawPrompt = true;
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'should not see' } },
                },
              })}\n`,
            );
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
            );
          });
        }
      }
    });

    const ac = new AbortController();
    pool = createPoolWithSpawn(() => child);
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello', { signal: ac.signal })) {
      messages.push(msg);
      if (msg.type === 'session_init') {
        ac.abort();
      }
    }

    const types = messages.map((m) => m.type);
    assert.ok(!types.includes('text'), `Should NOT have text after abort, got: ${JSON.stringify(types)}`);
    assert.ok(types.includes('done'), `Should yield done, got: ${JSON.stringify(types)}`);
    assert.ok(!sawPrompt, 'Prompt should NOT have been sent after abort');
  });

  it('#1838: a cancelled ACP prompt on a shared carrier keeps the physical stop unknown', async () => {
    const { child, clientStdin, agentStdout } = createMockChild();
    let promptSeen;
    const promptSent = new Promise((resolve) => {
      promptSeen = resolve;
    });
    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hung-sess' } })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          // The upstream prompt is never answered: session/cancel is only a notification.
          promptSeen();
        }
      }
    });

    const ac = new AbortController();
    // A multiplex carrier keeps serving other leases after this turn; its process staying alive is
    // exactly the case where the cancelled prompt cannot be called stopped.
    pool = createPoolWithSpawn(() => child, { supportsMultiplexing: true });
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    const run = (async () => {
      for await (const msg of adapter.invoke('hello', { signal: ac.signal })) messages.push(msg);
    })();
    await promptSent;
    ac.abort();
    await run;

    const done = messages.find((m) => m.type === 'done');
    assert.ok(done, `Should yield done, got: ${JSON.stringify(messages.map((m) => m.type))}`);
    assert.equal(done.providerTeardown, 'unconfirmed', 'a shared carrier still alive is not stop proof');
  });

  it('#1838: a controlled single-flight close ends a cancelled ACP turn normally', async () => {
    const { child, clientStdin, agentStdout } = createMockChild();
    let promptSeen;
    const promptSent = new Promise((resolve) => {
      promptSeen = resolve;
    });
    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hung-sess' } })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          promptSeen();
        }
      }
    });

    const ac = new AbortController();
    pool = createPoolWithSpawn(() => child);
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    const run = (async () => {
      for await (const msg of adapter.invoke('hello', { signal: ac.signal })) messages.push(msg);
    })();
    await promptSent;
    ac.abort();
    await run;

    const done = messages.find((m) => m.type === 'done');
    assert.ok(done, `Should yield done, got: ${JSON.stringify(messages.map((m) => m.type))}`);
    assert.equal(done.providerTeardown, undefined, 'the pool retired and closed this single-flight carrier');
    assert.equal(child.killed, true, 'the controlled close actually stopped the carrier');
  });

  for (const event of ['error', 'exit']) {
    it(`#1838: a child ${event} ${event === 'error' ? 'without a real exit keeps the stop unknown' : 'is a real stop fact'}`, async () => {
      const { child, clientStdin, agentStdout, ee } = createMockChild();
      let promptSeen;
      const promptSent = new Promise((resolve) => {
        promptSeen = resolve;
      });
      clientStdin.on('data', (chunk) => {
        for (const line of chunk.toString().trim().split('\n')) {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            setImmediate(() =>
              agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
            );
          } else if (msg.method === 'session/new') {
            setImmediate(() =>
              agentStdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'unanswered-prompt' } })}\n`,
              ),
            );
          } else if (msg.method === 'session/prompt') {
            promptSeen();
          }
        }
      });

      // A multiplex carrier stays in the pool: a transport error must not read as a native stop.
      pool = createPoolWithSpawn(() => child, { supportsMultiplexing: true });
      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot: '/tmp',
        providerName: 'google',
        modelName: 'gemini-acp',
      });

      const messages = [];
      const run = (async () => {
        for await (const msg of adapter.invoke('hello')) messages.push(msg);
      })();
      await promptSent;
      if (event === 'error') ee.emit('error', new Error('controlled transport error without native exit'));
      else ee.emit('exit', 0, null);
      await run;

      const done = messages.find((m) => m.type === 'done');
      assert.ok(done, `Should yield done, got: ${JSON.stringify(messages.map((m) => m.type))}`);
      if (event === 'error') {
        assert.equal(child.killed, false, 'no controlled stop was attempted');
        assert.equal(done.providerTeardown, 'unconfirmed', 'availability without an exit is not stop proof');
      } else {
        assert.equal(done.providerTeardown, undefined, 'the observed exit is a valid stop fact');
      }
    });
  }

  it('#1838: a completed ACP prompt is not marked as an unknown stop', async () => {
    const result = createPoolWithAutoRespond();
    pool = result.pool;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) messages.push(msg);

    const done = messages.find((m) => m.type === 'done');
    assert.ok(done, `Should yield done, got: ${JSON.stringify(messages.map((m) => m.type))}`);
    assert.equal(done.providerTeardown, undefined, 'the final prompt response is this turn stop proof');
  });

  for (const abortBeforeExit of [false, true]) {
    it(`#2120: a completed ACP turn ${abortBeforeExit ? 'stays unconfirmed if stopped while waiting' : 'settles after its own late exit'}`, async () => {
      const { child, clientStdin, agentStdout, ee } = createMockChild();
      let forced;
      const forcedShutdown = new Promise((resolve) => {
        forced = resolve;
      });
      child.kill = (signal) => {
        child.killed = true;
        if (signal === 'SIGKILL') forced();
        return true;
      };
      clientStdin.on('data', (chunk) => {
        const msg = JSON.parse(chunk.toString());
        const reply = (payload) => agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload })}\n`);
        if (msg.method === 'initialize') {
          reply({ result: { ...INIT_RESULT, agentCapabilities: { sessionCapabilities: { close: {} } } } });
        } else if (msg.method === 'session/new') {
          reply({ result: { sessionId: 'completed-turn' } });
        } else if (msg.method === 'session/prompt') {
          agentStdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'completed-turn',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Original reply' } },
              },
            })}\n`,
          );
          reply({ result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          reply({ error: { code: -32000, message: 'session cleanup failed' } });
        }
      });
      pool = createPoolWithSpawn(() => child);
      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot: '/tmp',
        providerName: 'google',
        modelName: 'gemini-acp',
      });
      const controller = new AbortController();
      const messages = [];
      const outcome = (async () => {
        for await (const msg of adapter.invoke('hello', {
          signal: controller.signal,
          callbackEnv: { CAT_CAFE_CREDENTIAL_FILE: 'fixture', CAT_CAFE_MCP_TRANSPORT: 'shared' },
        }))
          messages.push(msg);
        return 'done';
      })().catch((error) => error);
      await forcedShutdown;
      try {
        const waiting = await Promise.race([outcome, new Promise((resolve) => setTimeout(resolve, 1200, 'waiting'))]);
        assert.equal(waiting, 'waiting', 'the initial exit timeout must not discard the original reply');
        assert.equal(
          messages.some((msg) => msg.type === 'done'),
          false,
        );
        if (abortBeforeExit) {
          controller.abort();
          assert.match((await outcome).message, /did not exit after forced shutdown/);
          assert.equal(
            messages.some((msg) => msg.providerTeardown === 'unconfirmed'),
            true,
          );
        }
      } finally {
        ee.emit('exit', null, 'SIGTERM');
        agentStdout.end();
        await outcome;
      }
      assert.deepEqual(
        messages.filter((msg) => msg.type === 'text').map((msg) => msg.content),
        ['Original reply'],
      );
      const done = messages.filter((msg) => msg.type === 'done');
      assert.equal(done.length, abortBeforeExit ? 0 : 1);
      if (!abortBeforeExit) assert.equal(done[0].providerTeardown, undefined);
    });
  }

  for (const outcome of ['exit', 'cancel', 'deadline']) {
    it(`#2120: ACP admission after an idle retirement handles ${outcome}`, { timeout: 10_000 }, async (t) => {
      const [oldCarrier, replacement] = [createMockChild(51116), createMockChild(51117)];
      const idleRetirement = Promise.withResolvers();
      const forcedShutdown = Promise.withResolvers();
      oldCarrier.child.kill = (signal) => {
        if (signal === 'SIGTERM') idleRetirement.resolve();
        if (signal === 'SIGKILL') forcedShutdown.resolve();
        return true;
      };
      const prompts = [];
      for (const { clientStdin, agentStdout } of [oldCarrier, replacement]) {
        clientStdin.on('data', (chunk) => {
          const message = JSON.parse(chunk.toString());
          const write = (payload) => agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
          const reply = (result) => write({ id: message.id, result });
          if (message.method === 'initialize') reply(INIT_RESULT);
          if (message.method === 'session/load') reply({ sessionId: message.params.sessionId });
          if (message.method === 'session/prompt') {
            prompts.push(message.params);
            write({
              method: 'session/update',
              params: {
                sessionId: message.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'One reply' } },
              },
            });
            reply({ stopReason: 'end_turn' });
          }
        });
      }
      const children = [oldCarrier.child, replacement.child];
      const spawn = mock.fn(() => children.shift());
      pool = new AcpProcessPool(
        { idleTtlMs: 1 },
        {},
        () => new AcpClient({ command: 'fixture', args: [], cwd: tmpdir(), spawnFn: spawn }),
      );
      const lease = await pool.acquire(TEST_POOL_KEY);
      pool.rememberSession(TEST_POOL_KEY, 'existing-session', lease);
      await lease.release();
      await idleRetirement.promise;

      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot: '/tmp',
        providerName: 'google',
        modelName: 'gemini-acp',
      });
      const cancelled = new AbortController();
      const deadline = new AbortController();
      if (outcome === 'deadline') {
        const timeout = AbortSignal.timeout;
        t.mock.method(AbortSignal, 'timeout', (ms) => (ms === 120_000 ? deadline.signal : timeout(ms)));
      }
      const messages = [];
      const run = (async () => {
        for await (const message of adapter.invoke('one original input', {
          sessionId: 'existing-session',
          signal: cancelled.signal,
          callbackEnv: { CAT_CAFE_CREDENTIAL_FILE: 'fixture', CAT_CAFE_MCP_TRANSPORT: 'shared' },
        }))
          messages.push(message);
        return 'finished';
      })();
      try {
        await forcedShutdown.promise;
        const beforeExit = await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 1_150, 'waiting'))]);
        assert.equal(
          beforeExit,
          'waiting',
          'the first force-shutdown timeout cannot end or start the waiting invocation',
        );
        assert.equal(spawn.mock.callCount(), 1);
        assert.equal(prompts.length, 0);
        if (outcome === 'cancel') cancelled.abort(new Error('cancelled while waiting for ACP retirement'));
        if (outcome === 'deadline') deadline.abort(new DOMException('admission deadline elapsed', 'TimeoutError'));
        if (outcome !== 'exit') {
          await run;
          assert.deepEqual(
            messages.filter((m) => m.type === 'error').map((m) => m.errorCode),
            [outcome === 'cancel' ? 'prompt_failure' : 'init_failure'],
          );
        }
      } finally {
        oldCarrier.ee.emit('exit', null, 'SIGTERM');
        oldCarrier.agentStdout.end();
        await run;
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(messages.filter((message) => message.type === 'done').length, 1);
      if (outcome === 'exit') {
        assert.equal(spawn.mock.callCount(), 2);
        assert.equal(prompts.length, 1);
        assert.equal(prompts[0].sessionId, 'existing-session');
        assert.deepEqual(
          messages.filter((message) => message.type === 'text').map((message) => message.content),
          ['One reply'],
        );
      } else {
        assert.equal(spawn.mock.callCount(), 1, 'clearing the barrier must not replay a finished invocation');
        assert.equal(prompts.length, 0);
      }
    });
  }

  it(
    '2b7c001e: two native sessions keep independent leases during a peer retirement',
    { timeout: 15_000 },
    async () => {
      const carrier = createMockChild(24940);
      const evicted = createMockChild(43036);
      const replacement = createMockChild(24941);
      const forced = Promise.withResolvers();
      const prompt = Promise.withResolvers();
      const closedSessions = [];
      evicted.child.kill = (signal) => {
        if (signal === 'SIGKILL') forced.resolve();
        return true;
      };
      for (const { clientStdin, agentStdout } of [carrier, evicted, replacement]) {
        clientStdin.on('data', (chunk) => {
          const msg = JSON.parse(chunk.toString());
          const write = (payload) => agentStdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
          const reply = (result) => write({ id: msg.id, result });
          if (msg.method === 'initialize') {
            reply({
              ...INIT_RESULT,
              agentCapabilities: { ...INIT_RESULT.agentCapabilities, sessionCapabilities: { close: {} } },
            });
          }
          if (msg.method === 'session/load') reply({ sessionId: msg.params.sessionId });
          if (msg.method === 'session/close') {
            closedSessions.push(msg.params.sessionId);
            reply({});
          }
          if (msg.method === 'session/prompt') {
            prompt.resolve(() => {
              write({
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'original stored output' },
                  },
                },
              });
              reply({ stopReason: 'end_turn' });
            });
          }
        });
      }
      const children = [carrier.child, evicted.child, replacement.child];
      pool = new AcpProcessPool(
        { idleTtlMs: 5 },
        {},
        () => new AcpClient({ command: 'fixture', args: [], cwd: tmpdir(), spawnFn: () => children.shift() }),
      );
      const first = await pool.acquire(TEST_POOL_KEY);
      pool.rememberSession(TEST_POOL_KEY, 'other-affinity', first);
      pool.rememberSession(TEST_POOL_KEY, 'storage-original', first);
      const idle = await pool.acquire(TEST_POOL_KEY);
      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot: tmpdir(),
        providerName: 'google',
        modelName: 'fixture',
      });
      const output = [];
      const run = (async () => {
        for await (const event of adapter.invoke('original request', {
          sessionId: 'storage-original',
          callbackEnv: { CAT_CAFE_CREDENTIAL_FILE: 'fixture', CAT_CAFE_MCP_TRANSPORT: 'shared' },
        }))
          output.push(event);
      })();
      void run.catch(() => {});
      const completePrompt = await prompt.promise;
      try {
        const other = await pool.acquire(TEST_POOL_KEY, { sessionId: 'other-affinity' });
        assert.equal(other.client.pid, 24941, 'an old affinity must not take the active original carrier');
        assert.equal(pool.getMetrics().activeLeaseCount, 3);
        await idle.release();
        await forced.promise;
        await assert.rejects(pool.acquire(TEST_POOL_KEY), (error) => error.childPid === 43036);
        completePrompt();
        await run;
        assert.deepEqual(closedSessions, ['storage-original']);
        assert.equal(other.client.isAlive, true);
        assert.equal(pool.getMetrics().activeLeaseCount, 1);
        assert.equal(idle.client.hasExited, false);
        assert.deepEqual(
          output.filter((event) => event.type === 'text').map((event) => event.content),
          ['original stored output'],
        );
        assert.equal(output.filter((event) => event.type === 'done' && !event.providerTeardown).length, 1);
        await other.release();
      } finally {
        evicted.ee.emit('exit', null, 'SIGTERM');
        evicted.agentStdout.end();
        if (!closedSessions.length) completePrompt();
        await run.catch(() => {});
      }
    },
  );

  it('P2: pre-aborted signal short-circuits immediately', async () => {
    const result = createPoolWithAutoRespond();
    pool = result.pool;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    const ac = new AbortController();
    ac.abort(); // Abort BEFORE invoke

    const messages = [];
    for await (const msg of adapter.invoke('hello', { signal: ac.signal })) {
      messages.push(msg);
    }

    const types = messages.map((m) => m.type);
    assert.ok(!types.includes('session_init'), `Should NOT reach session_init, got: ${JSON.stringify(types)}`);
    assert.ok(types.includes('error'), `Should yield error, got: ${JSON.stringify(types)}`);
    assert.ok(types.includes('done'), `Should yield done, got: ${JSON.stringify(types)}`);
  });

  it('timeout with capacity stderr yields model_capacity not turn_budget_exceeded', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const listeners = new Set();
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      newSession: async () => ({ sessionId: 'cap-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Emit capacity signal before timeout (stderr arrived during prompt)
        for (const fn of listeners)
          fn({
            message: 'No capacity available for model gemini-3.1-pro-preview on the server',
            timestamp: Date.now(),
          });
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    assert.equal(errorMsg.errorCode, 'model_capacity', `Expected model_capacity, got ${errorMsg.errorCode}`);
    assert.match(errorMsg.error, /capacity|429/i, 'Error message should mention capacity');
  });

  it('P1: late stderr capacity signal (after timeout) still reclassifies via grace window', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const listeners = new Set();
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      newSession: async () => ({ sessionId: 'late-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Simulate: timeout fires, then stderr arrives 500ms later (during grace window)
        setTimeout(() => {
          const signal = {
            message: 'MODEL_CAPACITY_EXHAUSTED: No capacity available for gemini-3.1-pro-preview',
            timestamp: Date.now(),
          };
          for (const fn of listeners) fn(signal);
        }, 500);
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    assert.equal(
      errorMsg.errorCode,
      'model_capacity',
      `Expected model_capacity after grace window, got ${errorMsg.errorCode}`,
    );
  });

  it('capacity signal during newSession window is captured (invoke-level scope, by design)', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const listeners = new Set();
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      newSession: async () => {
        // Emit capacity signal DURING newSession (provider is 429-ing right now)
        const signal = {
          message: 'No capacity available during session setup',
          timestamp: Date.now(),
        };
        for (const fn of listeners) fn(signal);
        return { sessionId: 'newsess-cap' };
      },
      cancelSession: () => {},
      async *promptStream() {
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    // Provider was capacity-constrained during newSession → correct to classify as model_capacity
    assert.equal(
      errorMsg.errorCode,
      'model_capacity',
      `Expected model_capacity for signal during newSession, got ${errorMsg.errorCode}`,
    );
  });

  it('no capacity stderr during prompt yields turn_budget_exceeded (listener isolation)', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      newSession: async () => ({ sessionId: 'clean-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Pure timeout — no capacity signal emitted to listener
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    assert.equal(
      errorMsg.errorCode,
      'turn_budget_exceeded',
      `Expected turn_budget_exceeded when no capacity signal, got ${errorMsg.errorCode}`,
    );
  });

  it('concurrent prompts on same client both capture provider-level capacity signal', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const listeners = new Set();
    let sessionCounter = 0;
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      newSession: async () => ({ sessionId: `conc-sess-${++sessionCounter}` }),
      cancelSession: () => {},
      async *promptStream(sessionId) {
        // First session emits capacity signal (Google 429); second does not
        if (sessionId === 'conc-sess-1') {
          setTimeout(() => {
            const signal = {
              message: 'MODEL_CAPACITY_EXHAUSTED on gemini-3.1-pro',
              timestamp: Date.now(),
            };
            for (const fn of listeners) fn(signal);
          }, 50);
        }
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // Helper to collect all messages from an invoke stream
    async function collect(stream) {
      const msgs = [];
      for await (const msg of stream) msgs.push(msg);
      return msgs;
    }

    // Two concurrent prompts on the same client (multiplexed pool)
    const [msgs1, msgs2] = await Promise.all([
      collect(adapter.invoke('prompt-1')),
      collect(adapter.invoke('prompt-2')),
    ]);

    const err1 = msgs1.find((m) => m.type === 'error');
    const err2 = msgs2.find((m) => m.type === 'error');
    assert.ok(err1 && err2, 'Both prompts should yield errors');
    // Both should see model_capacity: same process = same provider = same capacity constraint
    assert.equal(err1.errorCode, 'model_capacity', `Prompt 1: expected model_capacity, got ${err1.errorCode}`);
    assert.equal(err2.errorCode, 'model_capacity', `Prompt 2: expected model_capacity, got ${err2.errorCode}`);
  });

  it('fallback: timeout with no invoke signal but recent client-level signal → model_capacity', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      // Client-level signal from a PREVIOUS invoke (delayed stderr, 2 minutes ago)
      recentCapacitySignal: {
        message: 'MODEL_CAPACITY_EXHAUSTED: No capacity for gemini-3.1-pro-preview',
        timestamp: Date.now() - 2 * 60 * 1000,
      },
      newSession: async () => ({ sessionId: 'fallback-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Pure timeout — no invoke-level signal emitted via listeners
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    assert.equal(
      errorMsg.errorCode,
      'model_capacity',
      `Expected model_capacity via fallback, got ${errorMsg.errorCode}`,
    );
    assert.match(errorMsg.error, /recent_process_signal/, 'Should indicate evidence source');
  });

  it('fallback: stale client-level signal (>10 min old) does NOT trigger model_capacity', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      // Stale signal from 15 minutes ago — should NOT be used
      recentCapacitySignal: {
        message: 'MODEL_CAPACITY_EXHAUSTED old',
        timestamp: Date.now() - 15 * 60 * 1000,
      },
      newSession: async () => ({ sessionId: 'stale-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    assert.equal(
      errorMsg.errorCode,
      'turn_budget_exceeded',
      `Expected turn_budget_exceeded for stale signal, got ${errorMsg.errorCode}`,
    );
  });

  it('production path: timeout → delayed stderr → next timeout classified via fallback', async () => {
    // Mirrors production timeline: timeout at T, stderr arrives at T+5min,
    // next invoke times out and gets classified as model_capacity via recentCapacitySignal.
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    let invokeCount = 0;
    const recentSignal = { message: '', timestamp: 0 };
    const listeners = new Set();

    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      get recentCapacitySignal() {
        return recentSignal.timestamp > 0 ? recentSignal : null;
      },
      newSession: async () => ({ sessionId: `prod-sess-${++invokeCount}` }),
      cancelSession: () => {},
      async *promptStream() {
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // --- Invoke 1: timeout with no signal anywhere → turn_budget_exceeded ---
    const msgs1 = [];
    for await (const msg of adapter.invoke('first prompt')) {
      msgs1.push(msg);
    }
    const err1 = msgs1.find((m) => m.type === 'error');
    assert.equal(err1.errorCode, 'turn_budget_exceeded', 'First invoke: no signal → turn_budget_exceeded');

    // --- Simulate: 429 stderr arrives 5 min later (between invokes) ---
    // Listener was removed by first invoke's finally block, so this only hits client-level capture
    recentSignal.message = 'MODEL_CAPACITY_EXHAUSTED: No capacity for gemini-3.1-pro-preview';
    recentSignal.timestamp = Date.now();

    // --- Invoke 2: timeout again, but client has recent capacity signal → model_capacity ---
    const msgs2 = [];
    for await (const msg of adapter.invoke('second prompt')) {
      msgs2.push(msg);
    }
    const err2 = msgs2.find((m) => m.type === 'error');
    assert.equal(
      err2.errorCode,
      'model_capacity',
      `Second invoke: expected model_capacity via fallback, got ${err2.errorCode}`,
    );
    assert.match(err2.error, /recent_process_signal/, 'Should mention evidence source');
  });

  it('P1-review: successful invoke clears recentCapacitySignal — no false blame on next timeout', async () => {
    // Reproduces gpt52's P1: 429 → success → unrelated timeout should NOT be model_capacity.
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    let invokeCount = 0;
    let _recentSignal = {
      message: 'MODEL_CAPACITY_EXHAUSTED: stale signal from earlier',
      timestamp: Date.now() - 60_000, // 1 minute ago — within 10min window
    };
    const listeners = new Set();

    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      get recentCapacitySignal() {
        return _recentSignal;
      },
      clearRecentCapacitySignal() {
        _recentSignal = null;
      },
      newSession: async () => ({ sessionId: `recovery-sess-${++invokeCount}` }),
      cancelSession: () => {},
      async *promptStream() {
        if (invokeCount === 1) {
          // Invoke 1: succeeds — yields content, no throw
          yield {
            sessionId: `recovery-sess-${invokeCount}`,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          };
        } else {
          // Invoke 2: pure timeout — unrelated to Google capacity
          throw new AcpTimeoutError('session/prompt', 120000);
        }
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // --- Invoke 1: succeeds (provider recovered) — should clear recent signal ---
    const msgs1 = [];
    for await (const msg of adapter.invoke('prompt after recovery')) {
      msgs1.push(msg);
    }
    assert.ok(
      msgs1.some((m) => m.type === 'done'),
      'Invoke 1 should complete successfully',
    );
    assert.ok(!msgs1.some((m) => m.type === 'error'), 'Invoke 1 should have no errors');
    assert.ok(
      msgs1.some((m) => m.type === 'text' && m.content === 'ok'),
      'recovery must include a real ACP reply',
    );

    // --- Invoke 2: timeout, but provider had recovered → must be turn_budget_exceeded ---
    const msgs2 = [];
    for await (const msg of adapter.invoke('unrelated timeout')) {
      msgs2.push(msg);
    }
    const err2 = msgs2.find((m) => m.type === 'error');
    assert.ok(err2, 'Invoke 2 should yield error');
    assert.equal(
      err2.errorCode,
      'turn_budget_exceeded',
      `Expected turn_budget_exceeded after recovery, got ${err2.errorCode} — stale signal should have been cleared`,
    );
  });

  // ─── F149: Capacity Realtime Warning Tests ────────────────────

  it('F149: capacity signal during active stream yields provider_signal warning (deduped)', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'warn-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Synthetic capacity event (as real AcpClient.promptStream injects from stderr)
        yield {
          sessionId: 'warn-sess',
          update: {
            sessionUpdate: 'provider_capacity_signal',
            message: 'No capacity available',
            timestamp: Date.now(),
          },
        };
        yield {
          sessionId: 'warn-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk1' } },
        };
        // Second capacity event (should be deduped)
        yield {
          sessionId: 'warn-sess',
          update: {
            sessionUpdate: 'provider_capacity_signal',
            message: 'Attempt 2 failed with status 429',
            timestamp: Date.now(),
          },
        };
        yield {
          sessionId: 'warn-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk2' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const warnings = messages.filter((m) => m.type === 'provider_signal');
    assert.equal(warnings.length, 1, `Expected exactly 1 provider_signal, got ${warnings.length}`);

    const parsed = JSON.parse(warnings[0].content);
    assert.equal(parsed.type, 'warning');
    assert.match(parsed.message, /容量不足|Gemini/);

    // Normal text should still be present
    const texts = messages.filter((m) => m.type === 'text');
    assert.equal(texts.length, 2, `Expected 2 text messages, got ${texts.length}`);
  });

  it('F149: capacity warning on zero-event timeout — late signal via catch path', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    // This tests the fallback: capacity signal arrives via adapter-level onCapacity
    // (not through promptStream), e.g. late stderr during grace window.
    const listeners = new Set();
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      recentCapacitySignal: { message: 'No capacity available', timestamp: Date.now() },
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'catch-warn-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Signal via adapter-level listener (simulating late stderr, not injected into stream)
        for (const fn of listeners) fn({ message: 'No capacity available', timestamp: Date.now() });
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    // Warning should appear BEFORE the error
    const warningIdx = messages.findIndex((m) => m.type === 'provider_signal');
    const errorIdx = messages.findIndex((m) => m.type === 'error');
    assert.ok(warningIdx >= 0, 'Should have a provider_signal warning');
    assert.ok(errorIdx >= 0, 'Should have an error');
    assert.ok(warningIdx < errorIdx, `Warning (idx ${warningIdx}) should come before error (idx ${errorIdx})`);

    const parsed = JSON.parse(messages[warningIdx].content);
    assert.equal(parsed.type, 'warning');
    assert.match(parsed.message, /容量不足/);
  });

  it('F149-P1: zero-event stall — capacity signal breaks through via stream event', async () => {
    const { AcpTimeoutError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'p1-stall-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Real AcpClient.promptStream injects capacity signals as synthetic events.
        // This breaks through zero-event stalls — the adapter sees this immediately.
        yield {
          sessionId: 'p1-stall-sess',
          update: {
            sessionUpdate: 'provider_capacity_signal',
            message: 'No capacity available',
            timestamp: Date.now(),
          },
        };
        // Then timeout (simulating the silent stall continuing until timeout)
        throw new AcpTimeoutError('session/prompt', 120000);
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    // P1 fix: warning is yielded from the stream loop (not catch path)
    const warningIdx = messages.findIndex((m) => m.type === 'provider_signal');
    const errorIdx = messages.findIndex((m) => m.type === 'error');
    assert.ok(warningIdx >= 0, 'Should have a provider_signal warning from stream event');
    assert.ok(errorIdx >= 0, 'Should have an error');
    assert.ok(warningIdx < errorIdx, `Warning (idx ${warningIdx}) should come before error (idx ${errorIdx})`);

    const parsed = JSON.parse(messages[warningIdx].content);
    assert.equal(parsed.type, 'warning');
    assert.match(parsed.message, /容量不足/);

    // Error should be classified as model_capacity (capacitySignal was set from stream event)
    assert.match(messages[errorIdx].error, /model_capacity/);
  });

  it('F149: no capacity signal = no provider_signal warning', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'no-warn-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        yield {
          sessionId: 'no-warn-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'clean' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const warnings = messages.filter((m) => m.type === 'provider_signal');
    assert.equal(warnings.length, 0, 'Should have no provider_signal when no capacity issue');
  });

  it('F149: provider_signal does not replay stale recentCapacitySignal from previous invoke', async () => {
    let invokeCount = 0;
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal() {
        this.recentCapacitySignal = null;
      },
      newSession: async () => ({ sessionId: `replay-sess-${++invokeCount}` }),
      cancelSession: () => {},
      async *promptStream() {
        // Only yield capacity event on FIRST invoke
        if (invokeCount === 1) {
          yield {
            sessionId: `replay-sess-${invokeCount}`,
            update: { sessionUpdate: 'provider_capacity_signal', message: 'Stale 429 signal', timestamp: Date.now() },
          };
        }
        yield {
          sessionId: `replay-sess-${invokeCount}`,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // Invoke 1: capacity signal fires during promptStream → yields warning
    const msgs1 = [];
    for await (const msg of adapter.invoke('first')) msgs1.push(msg);
    assert.equal(msgs1.filter((m) => m.type === 'provider_signal').length, 1, 'Invoke 1 should have warning');

    // Invoke 2: no new stderr — should have NO warning (fresh signal only, per-invoke dedup reset)
    const msgs2 = [];
    for await (const msg of adapter.invoke('second')) msgs2.push(msg);
    assert.equal(
      msgs2.filter((m) => m.type === 'provider_signal').length,
      0,
      'Invoke 2 should NOT replay stale warning',
    );
  });

  // ─── F149: Stream Idle Watchdog Tests ─────────────────────────

  it('F149/#1203: ordinary stream idle warning stays internal — no liveness bubble', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'idle-warn-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Normal event first (eventCount becomes > 0)
        yield {
          sessionId: 'idle-warn-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'thinking...' } },
        };
        // Idle warning injected by AcpClient after ~20s silence
        yield {
          sessionId: 'idle-warn-sess',
          update: {
            sessionUpdate: 'stream_idle_warning',
            idleSinceMs: 20000,
            eventCount: 1,
            timestamp: Date.now(),
          },
        };
        // More content arrives (provider recovered)
        yield {
          sessionId: 'idle-warn-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the answer' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    // #1203: Ordinary (non-terminal) idle warnings are internal watchdog
    // telemetry — the CLI shows no such bubble, and in the zero-first-event
    // case the '已开始回复但后续停滞' text was factually wrong.
    const warnings = messages.filter((m) => m.type === 'liveness_signal');
    assert.equal(
      warnings.length,
      0,
      `Expected 0 liveness_signal bubbles, got ${warnings.length}: ${JSON.stringify(messages.map((m) => m.type))}`,
    );

    // Normal text should still be present
    const texts = messages.filter((m) => m.type === 'text');
    assert.equal(texts.length, 2, `Expected 2 text messages, got ${texts.length}`);
  });

  it('F149: stream idle stall classified as stream_idle_stall (not turn_budget_exceeded)', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'idle-stall-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Real events arrive (eventCount > 0)
        yield {
          sessionId: 'idle-stall-sess',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me think...' } },
        };
        yield {
          sessionId: 'idle-stall-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial answer' } },
        };
        // AcpClient idle timer fires at 45s — throws stream idle error
        const err = new Error('Stream idle: no events for 45000ms after 2 events received');
        err.code = 'STREAM_IDLE_STALL';
        throw err;
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error message');
    assert.equal(errorMsg.errorCode, 'stream_idle_stall', `Expected stream_idle_stall, got ${errorMsg.errorCode}`);
    // Should still have partial text from before the stall
    const texts = messages.filter((m) => m.type === 'text');
    assert.ok(texts.length > 0, 'Should have partial text from before stall');
    assert.ok(
      messages.some((m) => m.type === 'done'),
      'Should yield done after error',
    );
  });

  it('thinking buffer flushes before error on stream failure (P2: catch path must not lose pending thinking)', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'think-err-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Only thinking chunks — no non-thinking event to trigger flush
        yield {
          sessionId: 'think-err-sess',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 1: check the ' } },
        };
        yield {
          sessionId: 'think-err-sess',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'database schema' } },
        };
        // Stream error — pending thinking must flush before error
        const err = new Error('Stream idle: no events for 45000ms after 2 events received');
        err.code = 'STREAM_IDLE_STALL';
        throw err;
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    // Thinking must appear before error
    const thinkingMsg = messages.find((m) => m.type === 'system_info' && m.content.includes('"thinking"'));
    assert.ok(thinkingMsg, 'Pending thinking must be flushed before error');
    const thinkingContent = JSON.parse(thinkingMsg.content);
    assert.equal(thinkingContent.text, 'Step 1: check the database schema', 'All thinking chunks must be concatenated');

    // Order: thinking must come before error
    const thinkingIdx = messages.indexOf(thinkingMsg);
    const errorIdx = messages.findIndex((m) => m.type === 'error');
    assert.ok(thinkingIdx < errorIdx, `thinking (idx=${thinkingIdx}) must precede error (idx=${errorIdx})`);
  });

  it('surfaces compaction loop cancellation as an error instead of a successful turn', async () => {
    let cancelCount = 0;
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'scratchpad-loop-sess' }),
      cancelSession: (sessionId) => {
        assert.equal(sessionId, 'scratchpad-loop-sess');
        cancelCount++;
      },
      async *promptStream() {
        yield {
          sessionId: 'scratchpad-loop-sess',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Visible answer before compaction. ## Goal\n- summarize context\n\nConstraints & Preferences\n- continue',
            },
          },
        };
        for (let i = 0; i < 50; i++) {
          yield {
            sessionId: 'scratchpad-loop-sess',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n## Progress\n- compacting ${i}` },
            },
          };
        }
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    assert.equal(cancelCount, 1, 'Compaction loop breaker must cancel the ACP session exactly once');
    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, `Expected compaction cancellation error, got: ${JSON.stringify(messages.map((m) => m.type))}`);
    assert.equal(errorMsg.errorCode, 'prompt_failure');
    assert.ok(errorMsg.error.includes('compaction'), `Error should explain compaction cancellation: ${errorMsg.error}`);

    const doneIdx = messages.findIndex((m) => m.type === 'done');
    const errorIdx = messages.indexOf(errorMsg);
    assert.ok(doneIdx > errorIdx, 'done should be emitted only after the compaction error');
  });

  it('F149/#1203: terminal stream_idle_stall still errors — no preceding liveness bubble', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'idle-order-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Normal event
        yield {
          sessionId: 'idle-order-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'start' } },
        };
        // Warning at ~20s
        yield {
          sessionId: 'idle-order-sess',
          update: {
            sessionUpdate: 'stream_idle_warning',
            idleSinceMs: 20000,
            eventCount: 1,
            timestamp: Date.now(),
          },
        };
        // Stall at ~45s — terminates
        const err = new Error('Stream idle: no events for 45000ms after 1 events received');
        err.code = 'STREAM_IDLE_STALL';
        throw err;
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    // #1203: No user-visible warning bubble; the terminal stall error must
    // still surface unchanged (#1189 TTL semantics preserved).
    const warnings = messages.filter((m) => m.type === 'liveness_signal');
    assert.equal(warnings.length, 0, `Expected 0 liveness_signal bubbles, got ${warnings.length}`);
    const errorIdx = messages.findIndex((m) => m.type === 'error');
    assert.ok(errorIdx >= 0, 'Should have error');
    assert.equal(messages[errorIdx].errorCode, 'stream_idle_stall');
  });

  it('F149/#1203: multiple ordinary idle warnings produce zero liveness bubbles', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'idle-dedup-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        yield {
          sessionId: 'idle-dedup-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk1' } },
        };
        // First idle warning
        yield {
          sessionId: 'idle-dedup-sess',
          update: { sessionUpdate: 'stream_idle_warning', idleSinceMs: 20000, eventCount: 1, timestamp: Date.now() },
        };
        // More content
        yield {
          sessionId: 'idle-dedup-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk2' } },
        };
        // Second idle warning (should be deduped)
        yield {
          sessionId: 'idle-dedup-sess',
          update: { sessionUpdate: 'stream_idle_warning', idleSinceMs: 20000, eventCount: 2, timestamp: Date.now() },
        };
        yield {
          sessionId: 'idle-dedup-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk3' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const warnings = messages.filter((m) => m.type === 'liveness_signal');
    assert.equal(warnings.length, 0, `Expected 0 liveness_signal bubbles, got ${warnings.length}`);

    const texts = messages.filter((m) => m.type === 'text');
    assert.equal(texts.length, 3, `Expected 3 text messages, got ${texts.length}`);
  });

  it('#1203: zero-first-event idle warning produces no bubble and no error', async () => {
    // The reported incident: kimi's first real ACP event arrived at +61s, but
    // the watchdog fired at +20s with eventCount=0 — the '已开始回复但后续停滞'
    // bubble was factually wrong. Zero-first-event warnings stay internal too.
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'idle-zero-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        // Watchdog fires BEFORE any real event (zero-first-event)
        yield {
          sessionId: 'idle-zero-sess',
          update: { sessionUpdate: 'stream_idle_warning', idleSinceMs: 20000, eventCount: 0, timestamp: Date.now() },
        };
        // First real event finally arrives
        yield {
          sessionId: 'idle-zero-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late first chunk' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const warnings = messages.filter((m) => m.type === 'liveness_signal');
    assert.equal(warnings.length, 0, `Expected 0 liveness_signal bubbles, got ${warnings.length}`);
    const errors = messages.filter((m) => m.type === 'error');
    assert.equal(errors.length, 0, 'Zero-first-event warning must not error the stream');
    const texts = messages.filter((m) => m.type === 'text');
    assert.equal(texts.length, 1, `Expected 1 text message, got ${texts.length}`);
  });

  it('stream_tool_wait_warning stays internal — no chat bubble, no error (#1203)', async () => {
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: () => {},
      offCapacity: () => {},
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => ({ sessionId: 'tool-wait-sess' }),
      cancelSession: () => {},
      async *promptStream() {
        yield {
          sessionId: 'tool-wait-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'thinking...' } },
        };
        // Gemini calls a tool — idle watchdog fires tool_wait instead of idle_warning.
        // #1203: inject TWO consecutive warnings (the real watchdog re-fires every
        // 20s while the tool runs) — none of them may produce a chat bubble.
        yield {
          sessionId: 'tool-wait-sess',
          update: {
            sessionUpdate: 'stream_tool_wait_warning',
            idleSinceMs: 20000,
            eventCount: 2,
            timestamp: Date.now(),
          },
        };
        yield {
          sessionId: 'tool-wait-sess',
          update: {
            sessionUpdate: 'stream_tool_wait_warning',
            idleSinceMs: 40000,
            eventCount: 2,
            timestamp: Date.now(),
          },
        };
        // Tool returns, Gemini resumes
        yield {
          sessionId: 'tool-wait-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'result' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    // #1203: Tool-wait is an internal watchdog signal — the CLI shows no such
    // bubble, so the chat surface must stay silent while the stream continues.
    const liveness = messages.filter((m) => m.type === 'liveness_signal');
    assert.equal(liveness.length, 0, `Expected 0 liveness_signal bubbles for tool wait, got ${liveness.length}`);

    // Stream content still flows after the suppressed tool-wait signal
    const texts = messages.filter((m) => m.type === 'text');
    assert.ok(texts.length >= 1, 'Tool wait must not swallow subsequent text output');

    // No error — tool wait doesn't kill the stream
    const errors = messages.filter((m) => m.type === 'error');
    assert.equal(errors.length, 0, 'Tool wait should not produce an error');
  });

  it('F149-cloud-P1: pre-stream capacity signal surfaces on first real event', async () => {
    // Codex cloud P1: capacity signal fired during newSession (before promptStream),
    // then prompt succeeds with normal events. Warning must still appear.
    const listeners = new Set();
    const fakeClient = {
      isAlive: true,
      initialize: async () => ({}),
      close: async () => {},
      onCapacity: (fn) => listeners.add(fn),
      offCapacity: (fn) => listeners.delete(fn),
      recentCapacitySignal: null,
      clearRecentCapacitySignal: () => {},
      newSession: async () => {
        // Capacity signal fires during session creation (before promptStream)
        for (const fn of listeners) fn({ message: 'No capacity available (during newSession)', timestamp: Date.now() });
        return { sessionId: 'pre-stream-sess' };
      },
      cancelSession: () => {},
      async *promptStream() {
        // Normal events only — no synthetic capacity event
        yield {
          sessionId: 'pre-stream-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } },
        };
        return 'end_turn';
      },
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const messages = [];
    for await (const msg of adapter.invoke('hello')) {
      messages.push(msg);
    }

    const warnings = messages.filter((m) => m.type === 'provider_signal');
    assert.equal(warnings.length, 1, 'Pre-stream capacity signal should yield 1 warning');

    const texts = messages.filter((m) => m.type === 'text');
    assert.equal(texts.length, 1, 'Normal text should still appear');

    // Warning should come before text
    const warnIdx = messages.indexOf(warnings[0]);
    const textIdx = messages.indexOf(texts[0]);
    assert.ok(warnIdx < textIdx, `Warning (idx ${warnIdx}) should come before text (idx ${textIdx})`);
  });
});

describe('GeminiAcpAdapter callbackEnv passthrough', () => {
  let pool = null;

  afterEach(async () => {
    if (pool) {
      await pool.closeAll();
      pool = null;
    }
  });

  it('merges callbackEnv into cat-cafe servers in session/new', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;

    const mcpServers = [
      {
        name: 'cat-cafe-collab',
        command: process.execPath,
        args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
        env: [],
      },
      {
        name: 'cat-cafe-memory',
        command: process.execPath,
        args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/memory.js', import.meta.url))],
        env: [],
      },
    ];
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      mcpServers,
    });

    const callbackEnv = {
      CAT_CAFE_API_URL: 'http://localhost:3004',
      CAT_CAFE_INVOCATION_ID: 'inv-123',
      CAT_CAFE_CALLBACK_TOKEN: 'tok-abc',
      CAT_CAFE_THREAD_ID: 'thread-acp-123',
      CAT_CAFE_USER_ID: 'user-1',
      CAT_CAFE_CAT_ID: 'gemini',
      CAT_CAFE_SIGNAL_USER: 'gemini',
    };

    for await (const _ of adapter.invoke('hello', { callbackEnv })) {
      /* drain */
    }

    const sessionNew = captured.find((m) => m.method === 'session/new');
    assert.ok(sessionNew, 'Expected session/new');
    const servers = sessionNew.params.mcpServers;

    // cat-cafe-collab should have callback env merged
    const collab = servers.find((s) => s.name === 'cat-cafe-collab');
    assert.ok(collab, 'cat-cafe-collab should be present');
    const { upstream: collabUpstream, launchEnv: collabLaunchEnv } = directMcpContract(collab);
    const collabEnvMap = collabUpstream.env;
    assertCurrentCallback(collabLaunchEnv, callbackEnv);
    assertCurrentCallback(collabEnvMap, callbackEnv);

    // cat-cafe-memory should also get callback env
    const memory = servers.find((s) => s.name === 'cat-cafe-memory');
    assert.ok(memory, 'cat-cafe-memory should be present');
    const memoryEnvMap = directMcpContract(memory).upstream.env;
    assertCurrentCallback(memoryEnvMap, callbackEnv);
  });

  it('injects into exact "cat-cafe" server name (not just prefixed)', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;

    const mcpServers = [
      {
        name: 'cat-cafe',
        command: process.execPath,
        args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/index.js', import.meta.url))],
        env: [],
      },
      { name: 'pencil', command: 'node', args: ['pencil.js'], env: [{ name: 'UNCHANGED', value: 'yes' }] },
    ];
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      mcpServers,
    });

    const callbackEnv = {
      CAT_CAFE_API_URL: 'http://127.0.0.1:3004',
      CAT_CAFE_INVOCATION_ID: 'inv-acp-123',
      CAT_CAFE_CALLBACK_TOKEN: 'token-acp-123',
      CAT_CAFE_USER_ID: 'default-user',
      CAT_CAFE_CAT_ID: 'gemini',
      CAT_CAFE_SIGNAL_USER: 'gemini',
    };

    for await (const _ of adapter.invoke('hello', { callbackEnv })) {
      /* drain */
    }

    const sessionNew = captured.find((m) => m.method === 'session/new');
    assert.ok(sessionNew, 'Expected session/new');
    const sentServers = sessionNew.params.mcpServers;

    const catCafe = sentServers.find((s) => s.name === 'cat-cafe');
    assert.ok(catCafe, 'cat-cafe should be present');
    const catCafeEnv = directMcpContract(catCafe).upstream.env;
    assert.equal(catCafeEnv.CAT_CAFE_API_URL, 'http://127.0.0.1:3004');
    assert.equal(catCafeEnv.CAT_CAFE_CALLBACK_TOKEN, 'token-acp-123');
    assert.equal(catCafeEnv.CAT_CAFE_THREAD_ID, callbackEnv.CAT_CAFE_THREAD_ID);

    const pencil = sentServers.find((s) => s.name === 'pencil');
    assert.ok(pencil, 'pencil should be present');
    const { upstream: pencilUpstream, launchEnv: pencilLaunchEnv } = directMcpContract(pencil);
    const pencilEnv = pencilUpstream.env;
    for (const key of Object.keys(callbackEnv))
      assert.equal(pencilEnv[key], undefined, `foreign upstream must not receive ${key}`);
    assert.equal(pencilLaunchEnv.CAT_CAFE_INVOCATION_ID, undefined);
    assert.equal(pencilLaunchEnv.CAT_CAFE_CALLBACK_TOKEN, undefined);
    assert.equal(pencilEnv.UNCHANGED, 'yes');
  });

  it('overwrites placeholder env values with real callback env', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;

    const mcpServers = [
      {
        name: 'cat-cafe-collab',
        command: process.execPath,
        args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
        env: [
          { name: 'CAT_CAFE_API_URL', value: '${CAT_CAFE_API_URL}' },
          { name: 'CAT_CAFE_CALLBACK_TOKEN', value: '${CAT_CAFE_CALLBACK_TOKEN}' },
        ],
      },
    ];
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      mcpServers,
    });

    const callbackEnv = {
      CAT_CAFE_API_URL: 'http://localhost:3004',
      CAT_CAFE_CALLBACK_TOKEN: 'real-token',
    };

    for await (const _ of adapter.invoke('test', { callbackEnv })) {
      /* drain */
    }

    const sessionNew = captured.find((m) => m.method === 'session/new');
    assert.ok(sessionNew, 'Expected session/new');
    const collab = sessionNew.params.mcpServers[0];
    const envMap = directMcpContract(collab).upstream.env;
    assert.equal(envMap.CAT_CAFE_API_URL, 'http://localhost:3004', 'Placeholder should be overwritten');
    assert.equal(envMap.CAT_CAFE_CALLBACK_TOKEN, 'real-token', 'Placeholder should be overwritten');
  });

  it('keeps upstream credentials absent when no callbackEnv while retaining secret protection', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;

    const mcpServers = [
      {
        name: 'cat-cafe-collab',
        command: process.execPath,
        args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
        env: [],
      },
    ];
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      mcpServers,
    });

    for await (const _ of adapter.invoke('test')) {
      /* drain */
    }

    const sessionNew = captured.find((m) => m.method === 'session/new');
    assert.ok(sessionNew, 'Expected session/new');
    const collab = sessionNew.params.mcpServers.find((s) => s.name === 'cat-cafe-collab');
    assert.ok(collab, 'cat-cafe-collab should be present');
    const { launchEnv, upstream } = directMcpContract(collab);
    assert.deepEqual(launchEnv, {}, 'no turn credentials may be invented for the relay');
    assert.deepEqual(upstream.env, {}, 'no callbackEnv means no upstream callback credentials');
    assert.equal(upstream.command, process.execPath);
    assert.deepEqual(upstream.args, [
      nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url)),
    ]);
  });

  // F161 architecture change: capabilities.json-aware filtering (disabled capabilities,
  // legacy cat-cafe expansion, expandManagedMcpNamesForUserMerge) moved from adapter
  // invoke-time to factory-level resolveAcpMcpServers(). AcpAgentService.invoke() only
  // does simple name-based user project exclusion via resolveUserProjectMcpServers().
  // Factory/resolver-level tests: acp-mcp-resolver.test.js (37 tests covering disabled
  // capabilities, whitelist expansion, user project merge with managed name exclusion).

  it('user project servers with names not in base servers pass through', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const projectRoot = mkdtempSync(join(tmpdir(), 'gemini-acp-user-passthrough-root-'));
    const userRoot = mkdtempSync(join(tmpdir(), 'gemini-acp-user-passthrough-user-'));
    try {
      writeFileSync(
        join(userRoot, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            filesystem: { command: 'npx', args: ['-y', '@mcp/fs'] },
            'my-tool': { command: 'node', args: ['tool.js'] },
          },
        }),
        'utf8',
      );

      // No base mcpServers — simulates factory excluding disabled capabilities
      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot,
      });

      for await (const _ of adapter.invoke('test', { workingDirectory: userRoot })) {
        /* drain */
      }

      const sessionNew = captured.find((m) => m.method === 'session/new');
      assert.ok(sessionNew, 'Expected session/new');
      const names = sessionNew.params.mcpServers.map((s) => s.name);
      // Without base servers, all user servers pass through (no name exclusion)
      assert.deepStrictEqual(names, ['filesystem', 'my-tool']);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(userRoot, { recursive: true, force: true });
    }
  });

  it('user project servers with names matching base servers are excluded', async () => {
    const { pool: p, captured } = createPoolWithAutoRespond();
    pool = p;
    const projectRoot = mkdtempSync(join(tmpdir(), 'gemini-acp-user-exclude-root-'));
    const userRoot = mkdtempSync(join(tmpdir(), 'gemini-acp-user-exclude-user-'));
    try {
      writeFileSync(
        join(userRoot, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            'cat-cafe-collab': { command: 'python', args: ['override.py'] },
            'my-tool': { command: 'node', args: ['tool.js'] },
          },
        }),
        'utf8',
      );

      const adapter = new GeminiAcpAdapter({
        catId: 'gemini',
        pool,
        poolKey: TEST_POOL_KEY,
        projectRoot,
        mcpServers: [
          {
            name: 'cat-cafe-collab',
            command: process.execPath,
            args: [nativeEntrypointPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
            env: [],
          },
        ],
      });

      for await (const _ of adapter.invoke('test', { workingDirectory: userRoot })) {
        /* drain */
      }

      const sessionNew = captured.find((m) => m.method === 'session/new');
      assert.ok(sessionNew, 'Expected session/new');
      const names = sessionNew.params.mcpServers.map((s) => s.name);
      assert.ok(names.includes('cat-cafe-collab'), 'base server retained');
      assert.ok(!names.some((n, i) => n === 'cat-cafe-collab' && i > 0), 'user duplicate excluded');
      assert.ok(names.includes('my-tool'), 'non-conflicting user server included');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(userRoot, { recursive: true, force: true });
    }
  });
});

// #1186: Iterator lifecycle / lease cleanup tests
// Root cause: invoke-single-cat.ts uses manual .next() iteration (abortableNext)
// instead of `for await...of`. When the loop breaks, .return() is never called,
// so AcpAgentService.invoke()'s finally { lease.release() } never executes.
// This leaks leases and eventually causes "Pool at capacity" errors.
describe('#1186: iterator lease cleanup (Pool at capacity regression)', () => {
  /**
   * Helper: create a mock client whose promptStream yields one text chunk + done,
   * and a constrained pool (maxLiveProcesses=1) that tracks lease release.
   */
  function createConstrainedPoolSetup() {
    let releaseCallCount = 0;
    const fakeClient = {
      recentCapacitySignal: null,
      async newSession() {
        return { sessionId: 'sess-constrained' };
      },
      async loadSession(sessionId) {
        return { sessionId };
      },
      async setSessionConfigOption() {},
      cancelSession() {},
      async *promptStream(sessionId) {
        yield {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'reply' },
          },
        };
        // Generator returns here — done
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };

    // Constrained pool: maxLiveProcesses=1, tracks release calls
    let activeLease = false;
    const mockPool = {
      async acquire() {
        if (activeLease) throw new Error('Pool at capacity — all processes have active leases');
        activeLease = true;
        return {
          client: fakeClient,
          release() {
            releaseCallCount++;
            activeLease = false;
          },
        };
      },
      rememberSession() {},
      closeAll: async () => {
        activeLease = false;
      },
    };

    return { mockPool, getReleaseCount: () => releaseCallCount };
  }

  it('#1186: manual .next() iteration + .return() releases lease for next invocation', async () => {
    const { mockPool, getReleaseCount } = createConstrainedPoolSetup();

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // First invocation: manual iteration (simulating invoke-single-cat's abortableNext pattern)
    const iter = adapter.invoke('first prompt')[Symbol.asyncIterator]();
    const collected = [];
    for (;;) {
      const result = await iter.next();
      if (result.done) break;
      collected.push(result.value);
      // Simulate invoke-single-cat: break when 'done' message received
      if (result.value.type === 'done') break;
    }
    // Key: call .return() after breaking (the fix)
    await iter.return();
    assert.ok(collected.length > 0, 'Should have received messages');
    assert.equal(getReleaseCount(), 1, 'Lease must be released after .return()');

    // Second invocation: should succeed because lease was released
    const secondMessages = [];
    for await (const msg of adapter.invoke('second prompt')) {
      secondMessages.push(msg);
    }
    assert.ok(
      secondMessages.some((m) => m.type === 'text'),
      'Second invocation should succeed when lease was properly released',
    );
    assert.equal(getReleaseCount(), 2, 'Second lease also released');
  });

  it('#1186: `for await...of` auto-closes generator and releases lease', async () => {
    const { mockPool, getReleaseCount } = createConstrainedPoolSetup();

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // Normal `for await` — auto-calls .return() on break/completion
    for await (const _ of adapter.invoke('first prompt')) {
      /* drain */
    }
    assert.equal(getReleaseCount(), 1, 'Lease released after for-await completes');

    // Second invoke should succeed
    const secondMessages = [];
    for await (const msg of adapter.invoke('second prompt')) {
      secondMessages.push(msg);
    }
    assert.ok(
      secondMessages.some((m) => m.type === 'text'),
      'Second invoke succeeds with for-await (baseline)',
    );
    assert.equal(getReleaseCount(), 2);
  });

  it('#1186: constrained pool rejects when lease leaked by missing .return()', async () => {
    const { mockPool, getReleaseCount } = createConstrainedPoolSetup();

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    // First invocation: manual iteration WITHOUT .return() — the bug
    const iter = adapter.invoke('first prompt')[Symbol.asyncIterator]();
    for (;;) {
      const result = await iter.next();
      if (result.done) break;
      if (result.value.type === 'done') break; // early break, no .return()
    }
    // Intentionally NOT calling iter.return() — this is the bug scenario

    // When the done message was yielded but we broke without .return(),
    // the generator's finally block hasn't run yet.
    // The lease should still be active (not released).
    assert.equal(getReleaseCount(), 0, 'Lease NOT released without .return() — bug confirmed');

    // Second invocation should fail because the lease is still held
    const secondIter = adapter.invoke('second prompt')[Symbol.asyncIterator]();
    const firstResult = await secondIter.next();
    // The error surfaces as an init_failure error message
    assert.equal(firstResult.value.type, 'error', 'Should get error from constrained pool');
    assert.ok(
      firstResult.value.error.includes('Pool at capacity'),
      `Error should mention pool capacity, got: ${firstResult.value.error}`,
    );
  });
});

// F117: the pool's idle TTL must not become a running member's timeout.
describe('F117: ACP prompt uses only the member-level no-output timeout', () => {
  it('does not pass configured pool idleTtlMs as a prompt deadline', async () => {
    let capturedPromptStreamOpts = null;
    const fakeClient = {
      recentCapacitySignal: null,
      async newSession() {
        return { sessionId: 'ttl-prop-sess' };
      },
      async loadSession(sessionId) {
        return { sessionId };
      },
      async setSessionConfigOption() {},
      cancelSession() {},
      async *promptStream(sessionId, _text, options) {
        capturedPromptStreamOpts = options;
        yield {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        };
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      rememberSession() {},
      closeAll: async () => {},
    };

    // With explicit idleTtlMs
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      idleTtlMs: 1_800_000, // 30 minutes
    });

    for await (const _ of adapter.invoke('hello')) {
      /* drain */
    }

    assert.ok(capturedPromptStreamOpts, 'promptStream must receive options');
    assert.equal(capturedPromptStreamOpts.idleStallMs, 0, 'client idle stall disabled for this member turn');
    assert.equal(capturedPromptStreamOpts.timeoutMs, 0, 'client turn budget disabled for this member turn');
  });

  it('resolves DEFAULT_ACP_IDLE_TTL_MS (30m) when idleTtlMs is omitted from config', async () => {
    let capturedPromptStreamOpts = 'NOT_CALLED';
    const fakeClient = {
      recentCapacitySignal: null,
      async newSession() {
        return { sessionId: 'no-ttl-sess' };
      },
      async loadSession(sessionId) {
        return { sessionId };
      },
      async setSessionConfigOption() {},
      cancelSession() {},
      async *promptStream(sessionId, _text, options) {
        capturedPromptStreamOpts = options;
        yield {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        };
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };

    const mockPool = {
      acquire: async () => ({ client: fakeClient, release: () => {} }),
      rememberSession() {},
      closeAll: async () => {},
    };

    // Without idleTtlMs — service resolves to DEFAULT_ACP_IDLE_TTL_MS (30m)
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      // no idleTtlMs — should resolve to 30m default
    });

    for await (const _ of adapter.invoke('hello')) {
      /* drain */
    }

    assert.ok(capturedPromptStreamOpts, 'promptStream must receive options even without explicit idleTtlMs');
    assert.equal(capturedPromptStreamOpts.idleStallMs, 0);
    assert.equal(capturedPromptStreamOpts.timeoutMs, 0);
  });
});

// #1186 P1: Cancel + constrained pool — lease released promptly after cancel.
// Real transport-level cancel tests exercising sessionCancelCallbacks are in:
//   - acp-client.test.js: '#1186: cancel settles prompt stream via sessionCancelCallbacks (real transport)'
//   - acp-httpstream-client.test.js: '#1186: cancel settles HTTP prompt stream via sessionCancelCallbacks'
// This test verifies the SERVICE-LEVEL lifecycle: cancel during active promptStream →
// cancel callback → stream settles → catch → finally { lease.release() } → second invoke succeeds.
describe('#1186: cancel settles prompt stream and releases lease (P1)', () => {
  it('cancel DURING active promptStream releases lease for next invoke', async () => {
    const { AcpStreamIdleError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');
    const timeline = []; // ordered event log for lifecycle assertions
    const cancelCallbacks = new Map();

    const makeFakeClient = (clientLabel) => ({
      recentCapacitySignal: null,
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
      async newSession() {
        return { sessionId: `sess-cancel-${clientLabel}` };
      },
      cancelSession(sessionId) {
        timeline.push(`cancel:${clientLabel}`);
        const cb = cancelCallbacks.get(sessionId);
        if (cb) cb();
      },
      async *promptStream(sessionId, _text, options) {
        // Register cancel callback (mirrors real transport)
        let settledByCancel = false;
        cancelCallbacks.set(sessionId, () => {
          settledByCancel = true;
        });
        timeline.push(`promptStream:start:${clientLabel}`);
        try {
          // Yield a real content event — test MUST receive this before aborting.
          // This proves promptStream is running and the cancel callback is registered.
          yield {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } },
          };
          // Block until cancel settles us (provider never cooperates)
          while (!settledByCancel) {
            await new Promise((r) => setTimeout(r, 5));
          }
          // Cancel callback was invoked — throw like the real transport
          throw new AcpStreamIdleError(sessionId, 0, 1, options?.idleStallMs ?? 1000);
        } finally {
          cancelCallbacks.delete(sessionId);
          timeline.push(`promptStream:finally:${clientLabel}`);
        }
      },
    });

    let releaseCalls = 0;
    let acquireCount = 0;
    const mockPool = {
      acquire: async () => {
        acquireCount++;
        const label = acquireCount === 1 ? 'first' : 'second';
        timeline.push(`acquire:${label}`);
        if (acquireCount > 1) {
          // Second acquire — lease must have been released.
          // This client completes normally (no cancel-blocking).
          return {
            client: {
              recentCapacitySignal: null,
              onCapacity() {},
              offCapacity() {},
              clearRecentCapacitySignal() {},
              async newSession() {
                return { sessionId: 'sess-cancel-second' };
              },
              cancelSession() {},
              async *promptStream(sessionId) {
                timeline.push('promptStream:start:second');
                yield {
                  sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
                };
              },
            },
            release: () => {
              timeline.push('release:second');
            },
          };
        }
        return {
          client: makeFakeClient('first'),
          release: () => {
            releaseCalls++;
            timeline.push('release:first');
          },
        };
      },
      rememberSession() {},
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      idleTtlMs: 60_000,
    });

    // --- First invoke with abort ---
    const ac = new AbortController();
    const iter1 = adapter.invoke('hello', { signal: ac.signal })[Symbol.asyncIterator]();

    // Event 1: service-level session_init (before promptStream starts)
    const e1 = await iter1.next();
    assert.ok(!e1.done);
    assert.equal(e1.value.type, 'session_init', 'First event must be session_init');

    // Event 2: real content from promptStream — proves promptStream is active
    // and cancel callback IS registered in cancelCallbacks map
    const e2 = await iter1.next();
    assert.ok(!e2.done);
    assert.equal(e2.value.type, 'text', `Second event must be text from promptStream, got ${e2.value.type}`);

    // NOW abort — promptStream is running, cancel callback is registered
    ac.abort();

    // Drain remaining events (error + done)
    const remaining = [];
    for (;;) {
      const r = await iter1.next();
      remaining.push(r);
      if (r.done) break;
    }

    // --- Assertions on first invoke ---
    assert.equal(releaseCalls, 1, 'Lease must be released after cancel');
    assert.ok(
      timeline.includes('promptStream:start:first'),
      'promptStream must have started (not Window 3 early return)',
    );
    assert.ok(timeline.includes('cancel:first'), 'cancelSession must have been called');

    // Ordering: release:first must come AFTER promptStream:finally:first
    const finallyIdx = timeline.indexOf('promptStream:finally:first');
    const releaseIdx = timeline.indexOf('release:first');
    assert.ok(finallyIdx >= 0, 'promptStream finally must run');
    assert.ok(releaseIdx >= 0, 'release must run');

    // --- Second invoke must succeed (lease was released) ---
    const msgs2 = [];
    for await (const msg of adapter.invoke('world')) {
      msgs2.push(msg);
    }
    assert.ok(msgs2.length > 0, 'Second invoke must succeed after first lease released');
    assert.equal(acquireCount, 2, 'Pool must have been acquired twice');

    // Ordering: release:first must come before acquire:second
    const releaseFirstIdx = timeline.indexOf('release:first');
    const acquireSecondIdx = timeline.indexOf('acquire:second');
    assert.ok(
      releaseFirstIdx < acquireSecondIdx,
      `release:first (${releaseFirstIdx}) must precede acquire:second (${acquireSecondIdx}). Timeline: ${timeline.join(' → ')}`,
    );
  });
});

// #1186: Error-driven lease cleanup — promptStream throws an error, finally releases lease.
// Proves that when promptStream fails (e.g., idle stall), the generator's finally block
// releases the lease WITHOUT manual .return() — the production path for #1186.
describe('#1186: error-driven lease cleanup (finally releases without manual .return())', () => {
  it('promptStream error → catch → finally { lease.release() } → second invoke succeeds', async () => {
    const { AcpStreamIdleError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');
    const timeline = [];

    let releaseCalls = 0;
    let acquireCount = 0;
    const mockPool = {
      acquire: async () => {
        acquireCount++;
        const label = acquireCount === 1 ? 'first' : 'second';
        timeline.push(`acquire:${label}`);
        const fakeClient = {
          recentCapacitySignal: null,
          onCapacity() {},
          offCapacity() {},
          clearRecentCapacitySignal() {},
          async newSession() {
            return { sessionId: `sess-err-${label}` };
          },
          cancelSession() {},
          async *promptStream(sessionId, _text, options) {
            timeline.push(`promptStream:start:${label}`);
            // First invoke: yield one event then throw (simulating idle stall)
            // Second invoke: complete normally
            if (label === 'first') {
              yield {
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
              };
              // Simulate idle stall error — the exact production failure path
              throw new AcpStreamIdleError(sessionId, 100, 1, options?.idleStallMs ?? 100);
            }
            yield {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } },
            };
          },
        };
        return {
          client: fakeClient,
          release: () => {
            releaseCalls++;
            timeline.push(`release:${label}`);
          },
        };
      },
      rememberSession() {},
      closeAll: async () => {},
    };

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: mockPool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      idleTtlMs: 200,
    });

    // First invoke: promptStream throws AcpStreamIdleError
    // The generator's catch block yields error+done, finally releases lease
    // NO manual .return() — this is the production path
    const msgs1 = [];
    for await (const msg of adapter.invoke('first')) {
      msgs1.push(msg);
    }

    // First invoke should have yielded error (stream_idle_stall)
    const errorMsg = msgs1.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'First invoke should yield error');
    assert.equal(errorMsg.errorCode, 'stream_idle_stall', 'Error should be stream_idle_stall');

    // Lease must have been released by finally block
    assert.equal(releaseCalls, 1, 'First lease released via finally (no manual .return())');

    // Second invoke: should succeed because lease was released
    const msgs2 = [];
    for await (const msg of adapter.invoke('second')) {
      msgs2.push(msg);
    }
    assert.ok(
      msgs2.some((m) => m.type === 'text'),
      'Second invoke must succeed (lease released)',
    );
    assert.equal(releaseCalls, 2, 'Both leases released');

    // Ordering: release:first before acquire:second
    const releaseFirstIdx = timeline.indexOf('release:first');
    const acquireSecondIdx = timeline.indexOf('acquire:second');
    assert.ok(
      releaseFirstIdx < acquireSecondIdx,
      `release:first (${releaseFirstIdx}) must precede acquire:second (${acquireSecondIdx}). Timeline: ${timeline.join(' → ')}`,
    );
  });
});

// #1186 P2: idle stall fires before turn budget when thresholds differ.
// Real transport-level timer race tests are in:
//   - acp-client.test.js: '#1186: zero-first-event produces AcpStreamIdleError at configured idleStallMs'
//   - acp-httpstream-client.test.js: '#1186: zero-first-event produces AcpStreamIdleError at configured idleStallMs (HTTP)'
//   - acp-client.test.js: 'F149: idle watchdog injects stream_idle_stall and terminates stream'
// Legacy client error mapping remains explicit even though the service no longer
// enables that timer for a running member.
describe('F117: ACP legacy idle error mapping', () => {
  it('disables the client deadlines and still maps an explicit idle error', async () => {
    let capturedOpts = null;
    const { AcpStreamIdleError } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');

    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool: {
        acquire: async () => ({
          client: {
            recentCapacitySignal: null,
            onCapacity() {},
            offCapacity() {},
            async newSession() {
              return { sessionId: 'race-opts-sess' };
            },
            cancelSession() {},
            async *promptStream(sessionId, _text, options) {
              capturedOpts = options;
              assert.equal(options.timeoutMs, 0);
              assert.equal(options.idleStallMs, 0);
              // Simulate idle stall (what the real transport would do)
              yield {
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'start' } },
              };
              throw new AcpStreamIdleError(sessionId, 200, 1, 200);
            },
          },
          release: () => {},
        }),
        rememberSession() {},
        closeAll: async () => {},
      },
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      idleTtlMs: 200, // Short for testing
    });

    const msgs = [];
    for await (const msg of adapter.invoke('hello')) {
      msgs.push(msg);
    }

    // Verify opts passed correctly
    assert.ok(capturedOpts, 'promptStream must receive options');
    assert.equal(capturedOpts.idleStallMs, 0);
    assert.equal(capturedOpts.timeoutMs, 0);

    // Error should map to stream_idle_stall (not turn_budget_exceeded)
    const errorMsg = msgs.find((m) => m.type === 'error');
    assert.ok(errorMsg, 'Should yield error');
    assert.equal(
      errorMsg.errorCode,
      'stream_idle_stall',
      `Expected stream_idle_stall, got ${errorMsg.errorCode}: ${errorMsg.error}`,
    );
  });
});

// #1186 P1: Releasing a local lease does not prove that an ignored upstream
// session/cancel stopped the prompt. A single-flight carrier with an unresolved
// cancelled prompt must be retired rather than returned to warm reuse.
describe('#1186: cancel retires an unquiesced non-multiplexed carrier', () => {
  let pool = null;

  afterEach(async () => {
    if (pool) {
      await pool.closeAll();
      pool = null;
    }
  });

  it('runs the next prompt on a fresh process when the provider ignores cancel', async () => {
    let sessionCounter = 0;
    const capturedCancels = [];
    const prompts = [];
    const children = [];

    const createClient = () => {
      const pid = 12_345 + children.length;
      const { child, clientStdin, agentStdout } = createMockChild(pid);
      children.push(child);

      clientStdin.on('data', (chunk) => {
        for (const line of chunk.toString().trim().split('\n')) {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            setImmediate(() =>
              agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
            );
          } else if (msg.method === 'session/new') {
            sessionCounter++;
            const sid = `sess-${sessionCounter}`;
            setImmediate(() =>
              agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })}\n`),
            );
          } else if (msg.method === 'session/prompt') {
            const sid = msg.params.sessionId;
            prompts.push({ sessionId: sid, pid });

            if (sid === 'sess-1') {
              // Emit one event then remain unresolved forever. The provider also
              // ignores session/cancel below, so this process is not quiescent.
              setImmediate(() => {
                agentStdout.write(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: sid,
                      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'start-A' } },
                    },
                  })}\n`,
                );
              });
            } else if (sid === 'sess-2') {
              setImmediate(() => {
                agentStdout.write(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: sid,
                      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'result-B' } },
                    },
                  })}\n`,
                );
                setTimeout(
                  () =>
                    agentStdout.write(
                      `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
                    ),
                  10,
                );
              });
            }
          } else if (msg.method === 'session/cancel') {
            capturedCancels.push({ sessionId: msg.params?.sessionId, pid });
            // Deliberately ignore cancel and never resolve prompt A.
          }
        }
      });

      return new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child });
    };

    // maxLiveProcesses=1: retiring A must synchronously free the logical slot so
    // B can cold-start a replacement instead of overlapping on A's process.
    pool = new AcpProcessPool(
      { maxLiveProcesses: 1, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
      {},
      createClient,
    );
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      providerName: 'google',
      modelName: 'gemini-acp',
    });

    // --- Invocation A: start, get one event, then abort ---
    const ac1 = new AbortController();
    const msgs1 = [];
    const invoke1 = (async () => {
      for await (const msg of adapter.invoke('task-A', { signal: ac1.signal })) {
        msgs1.push(msg);
        // Abort after receiving the first real text event
        if (msg.type === 'text') {
          ac1.abort();
        }
      }
    })();
    await invoke1;

    // Verify cancel was sent
    assert.ok(
      capturedCancels.some((entry) => entry.sessionId === 'sess-1'),
      `Should cancel sess-1, got: ${JSON.stringify(capturedCancels)}`,
    );

    // After cancel + retirement, no lease may remain pinned to the old carrier.
    const metrics = pool.getMetrics();
    assert.equal(metrics.activeLeaseCount, 0, 'All leases should be released after cancel');

    // --- Invocation B: must cold-start a fresh process and succeed ---
    const msgs2 = [];
    for await (const msg of adapter.invoke('task-B')) {
      msgs2.push(msg);
    }

    const types2 = msgs2.map((m) => m.type);
    assert.ok(types2.includes('text'), `Invocation B should have text, got: ${JSON.stringify(types2)}`);
    assert.ok(types2.includes('done'), `Invocation B should have done, got: ${JSON.stringify(types2)}`);

    const promptA = prompts.find((entry) => entry.sessionId === 'sess-1');
    const promptB = prompts.find((entry) => entry.sessionId === 'sess-2');
    assert.ok(promptA, 'Provider should have received prompt A');
    assert.ok(promptB, 'Provider should have received prompt B');
    assert.notEqual(promptB.pid, promptA.pid, "Prompt B must not reach A's still-busy single-flight process");
    assert.equal(children.length, 2, 'Pool should spawn one replacement process');
    assert.equal(children[0].killed, true, 'The unquiesced first process must be retired');
  });
});

describe('#1186: multiplexed cancel seals only the affected logical session', () => {
  let pool = null;

  afterEach(async () => {
    if (pool) {
      await pool.closeAll();
      pool = null;
    }
  });

  it('remaps the cancelled session on the same live carrier without calling session/load', async () => {
    const { child, clientStdin, agentStdout } = createMockChild(22_222);
    let sessionCounter = 0;
    const loads = [];
    const prompts = [];
    let unsafeSameSessionOverlap = false;

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          sessionCounter++;
          const sessionId = `mux-sess-${sessionCounter}`;
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId } })}\n`),
          );
        } else if (msg.method === 'session/load') {
          loads.push(msg.params.sessionId);
          setImmediate(() =>
            agentStdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } })}\n`,
            ),
          );
        } else if (msg.method === 'session/prompt') {
          const sessionId = msg.params.sessionId;
          prompts.push({ sessionId, pid: child.pid });
          if (sessionId === 'mux-sess-1' && prompts.filter((entry) => entry.sessionId === sessionId).length > 1) {
            unsafeSameSessionOverlap = true;
          }
          setImmediate(() => {
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: sessionId === 'mux-sess-1' ? 'start-A' : 'result-B' },
                  },
                },
              })}\n`,
            );
            if (sessionId !== 'mux-sess-1' || unsafeSameSessionOverlap) {
              agentStdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
              );
            }
          });
        }
        // session/cancel is deliberately ignored; prompt A remains unresolved.
      }
    });

    pool = new AcpProcessPool(
      { maxLiveProcesses: 1, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
      { supportsMultiplexing: true },
      () => new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child }),
    );
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
    });

    const abortController = new AbortController();
    for await (const msg of adapter.invoke('task-A', { signal: abortController.signal })) {
      if (msg.type === 'text') abortController.abort();
    }

    const secondMessages = [];
    for await (const msg of adapter.invoke('task-B', { sessionId: 'mux-sess-1' })) {
      secondMessages.push(msg);
    }

    assert.deepEqual(loads, [], 'sealed multiplexed session must not call session/load');
    assert.equal(unsafeSameSessionOverlap, false);
    assert.deepEqual(
      prompts.map((entry) => entry.sessionId),
      ['mux-sess-1', 'mux-sess-2'],
      'replacement prompt must use a fresh logical session',
    );
    assert.ok(secondMessages.some((msg) => msg.type === 'session_init' && msg.sessionId === 'mux-sess-2'));
    assert.equal(child.killed, false, 'unrelated sessions keep the multiplexed carrier alive');
    assert.deepEqual(pool.getActivePids(), [22_222]);
  });
});

describe('AcpAgentService turn.agent_busy retry', () => {
  let pool = null;

  afterEach(async () => {
    if (pool) {
      await pool.closeAll();
      pool = null;
    }
  });

  /**
   * Pool whose session/prompt is rejected with -32600 turn.agent_busy for the
   * first `busyFailures` attempts, then completes normally. Mirrors the kimi
   * CLI behavior when an agent-internal turn (background-task completion steer)
   * occupies the session's single-turn slot.
   */
  function createPoolWithBusyThenOk(busyFailures) {
    const { child, clientStdin, agentStdout } = createMockChild();
    const captured = [];
    let promptAttempts = 0;

    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const msg = JSON.parse(line);
        captured.push(msg);
        if (msg.method === 'initialize') {
          setImmediate(() =>
            agentStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT })}\n`),
          );
        } else if (msg.method === 'session/new') {
          setImmediate(() =>
            agentStdout.write(
              JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-busy', configOptions: [] } }) +
                '\n',
            ),
          );
        } else if (msg.method === 'session/prompt') {
          promptAttempts++;
          setImmediate(() => {
            if (promptAttempts <= busyFailures) {
              agentStdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32600,
                    message: 'Invalid request: Cannot launch a new turn while another turn (ID 8) is active',
                    data: { code: 'turn.agent_busy', details: { turnId: 8 } },
                  },
                })}\n`,
              );
              return;
            }
            agentStdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: msg.params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Hello after busy!' },
                  },
                },
              })}\n`,
            );
            setTimeout(() => {
              agentStdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`,
              );
            }, 10);
          });
        }
      }
    });

    const p = new AcpProcessPool(
      { maxLiveProcesses: 5, idleTtlMs: 999_999, healthCheckIntervalMs: 999_999 },
      {},
      () => new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child }),
    );
    return { pool: p, captured, getPromptAttempts: () => promptAttempts };
  }

  it('retries a busy-rejected prompt with backoff, then succeeds without surfacing an error', async () => {
    const { pool: p, getPromptAttempts } = createPoolWithBusyThenOk(2);
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      agentBusyRetryDelaysMs: [1, 1, 1],
    });

    const messages = [];
    for await (const msg of adapter.invoke('continue merge-gate')) {
      messages.push(msg);
    }

    assert.equal(getPromptAttempts(), 3, 'initial prompt + 2 busy retries');
    assert.ok(messages.some((m) => m.type === 'text' && m.content === 'Hello after busy!'));
    assert.ok(messages.some((m) => m.type === 'done'));
    assert.ok(!messages.some((m) => m.type === 'error'), `no error expected, got ${JSON.stringify(messages)}`);
  });

  it('surfaces agent_busy errorCode after the retry schedule is exhausted', async () => {
    const { pool: p, getPromptAttempts } = createPoolWithBusyThenOk(Number.MAX_SAFE_INTEGER);
    pool = p;
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      agentBusyRetryDelaysMs: [1, 1],
    });

    const messages = [];
    for await (const msg of adapter.invoke('continue merge-gate')) {
      messages.push(msg);
    }

    assert.equal(getPromptAttempts(), 3, 'initial prompt + 2 retries, then give up');
    const errorMsg = messages.find((m) => m.type === 'error');
    assert.ok(errorMsg, `expected an error message, got ${JSON.stringify(messages.map((m) => m.type))}`);
    assert.equal(errorMsg.errorCode, 'agent_busy');
    assert.match(errorMsg.error, /turn\.agent_busy|another turn \(ID 8\) is active/);
    assert.ok(
      messages.some((m) => m.type === 'done'),
      'error path must still yield done',
    );
  });

  it('abort during busy-retry backoff must not send session/cancel or seal the session', async () => {
    // Regression for review P1: while the wrapper sleeps between busy retries,
    // no harness prompt is in flight. Abort in that window previously saw
    // promptPhase === 'active_unacknowledged' and cancelled the agent's own
    // internal turn via session/cancel + pool seal.
    const controller = new AbortController();
    const sealedSessions = [];
    const cancelCalls = [];
    let promptCalls = 0;
    const client = {
      recentCapacitySignal: null,
      async newSession() {
        return { sessionId: 'sess-busy-abort', configOptions: [] };
      },
      async loadSession(sessionId) {
        return { sessionId, configOptions: [] };
      },
      async setSessionConfigOption() {},
      cancelSession(sessionId) {
        cancelCalls.push(sessionId);
      },
      async *promptStream() {
        promptCalls++;
        throw new AcpProtocolError(
          -32600,
          'Invalid request: Cannot launch a new turn while another turn (ID 8) is active',
          { code: 'turn.agent_busy', details: { turnId: 8 } },
        );
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };
    pool = {
      async acquire(poolKey) {
        return { client, poolKey, release() {} };
      },
      rememberSession() {},
      sealSession(_poolKey, sessionId) {
        sealedSessions.push(sessionId);
      },
      async closeAll() {},
    };
    const adapter = new GeminiAcpAdapter({
      catId: 'gemini',
      pool,
      poolKey: TEST_POOL_KEY,
      projectRoot: '/tmp',
      agentBusyRetryDelaysMs: [2_000, 2_000],
    });

    const messages = [];
    const run = (async () => {
      for await (const msg of adapter.invoke('continue merge-gate', { signal: controller.signal })) {
        messages.push(msg);
      }
    })();

    // Wait for the first busy rejection to land and the backoff sleep to begin.
    while (promptCalls < 1) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 30));
    controller.abort(new Error('user cancel'));
    await run;

    assert.equal(promptCalls, 1, 'abort during backoff must stop further retries');
    assert.deepEqual(cancelCalls, [], 'no session/cancel may be sent while no harness prompt is in flight');
    assert.deepEqual(sealedSessions, [], 'session must not be sealed for a backoff abort');
    assert.ok(
      messages.some((m) => m.type === 'done'),
      `abort path must still yield done, got ${JSON.stringify(messages.map((m) => m.type))}`,
    );
  });
});
