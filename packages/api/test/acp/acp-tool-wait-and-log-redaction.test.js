/**
 * Regression tests for #1418:
 * - Tool-call ID lifecycle tracking across stdio AcpClient and AcpHttpStreamClient
 * - Vendor/lifecycle notifications (`hook_execution`, `pending_interaction`,
 *   `interaction_resolved`, `task_backgrounded`, `_x.ai/queue/changed`) must not
 *   clear active tool-wait state
 * - Raw vendor/unclassified notification bodies never leak prompt text into logs
 * - Configured idle TTL preserves `idleKind: 'tool_wait'` vs `'idle'` truth
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it, mock } from 'node:test';

const { AcpClient, AcpStreamIdleError } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js'
);
const { AcpHttpStreamClient } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpHttpStreamClient.js'
);
const { AcpToolWaitTracker, isVendorInternalNotification } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-tool-wait-tracker.js'
);

const INIT_RESULT = {
  protocolVersion: 1,
  authMethods: [],
  agentInfo: { name: 'grok-acp', title: 'Grok ACP Test Agent', version: '1.0.5' },
  agentCapabilities: { loadSession: true },
};

function createStdioMockChild() {
  const agentStdout = new PassThrough();
  const agentStderr = new PassThrough();
  const clientStdin = new PassThrough();
  const ee = new EventEmitter();
  const child = {
    pid: 54321,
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
  return { child, clientStdin, agentStdout };
}

function agentRespond(stdout, id, result) {
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function agentNotify(stdout, method, params) {
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

function startJsonRpcServer(handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const response = await handler(message, res);
    if (response === undefined) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(`${JSON.stringify(response)}\n`);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

describe('AcpToolWaitTracker unit lifecycle (#1418)', () => {
  it('keeps tool wait active across hook_execution, pending_interaction, progress updates, and interaction_resolved', () => {
    const tracker = new AcpToolWaitTracker();
    assert.equal(tracker.isWaiting(), false);
    assert.equal(tracker.waitKind(), 'idle');

    tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'call-1' });
    assert.equal(tracker.isWaiting(), true);

    tracker.observe({ sessionUpdate: 'hook_execution', hookName: 'pre-tool' });
    assert.equal(tracker.isWaiting(), true, 'hook_execution must not clear active tool');

    tracker.observe({ sessionUpdate: 'pending_interaction', toolCallId: 'call-1' });
    assert.equal(tracker.isWaiting(), true);

    tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' });
    assert.equal(tracker.isWaiting(), true, 'non-terminal tool_call_update must not settle tool');

    tracker.observe({ sessionUpdate: 'interaction_resolved', toolCallId: 'call-1' });
    assert.equal(tracker.isWaiting(), true, 'interaction_resolved must not settle active tool_call');

    tracker.observe({ sessionId: 's1', entries: [{ text: 'SECRET' }] }, '_x.ai/queue/changed');
    assert.equal(tracker.isWaiting(), true, 'vendor queue notification must not clear active tool');

    tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
    assert.equal(tracker.isWaiting(), false, 'terminal completed update settles its own tool_call');
    assert.equal(tracker.waitKind(), 'idle');
  });

  it('settles only the matching toolCallId when multiple tools are active', () => {
    const tracker = new AcpToolWaitTracker();
    tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'call-a' });
    tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'call-b' });
    assert.equal(tracker.activeToolCount(), 2);

    tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-a', status: 'failed' });
    assert.equal(tracker.isWaiting(), true);
    assert.equal(tracker.activeToolCount(), 1);

    tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call-b', status: 'completed' });
    assert.equal(tracker.isWaiting(), false);
    assert.equal(tracker.activeToolCount(), 0);
  });

  it('tracks neutral paired wait_started / wait_ended and recognizes vendor internal methods', () => {
    const tracker = new AcpToolWaitTracker();
    tracker.observe({ sessionUpdate: 'wait_started', waitId: 'bg-task-1' });
    tracker.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } });
    assert.equal(tracker.isWaiting(), true);
    assert.equal(tracker.waitKind(), 'tool_wait');

    // Unknown vendor-specific strings do not mutate shared tracker state
    tracker.observe({ sessionUpdate: 'task_backgrounded', taskId: 'vendor-only' });
    tracker.observe({ sessionUpdate: 'wait_ended', waitId: 'bg-task-1' });
    assert.equal(tracker.isWaiting(), false);
    assert.equal(tracker.waitKind(), 'idle');

    assert.equal(isVendorInternalNotification('_x.ai/queue/changed'), true);
    assert.equal(isVendorInternalNotification('session/update'), false);
  });

  it('tracks paired permission_pending / permission_resolved by requestId without leaking wait state', () => {
    const tracker = new AcpToolWaitTracker();
    tracker.observe({ sessionUpdate: 'permission_pending', requestId: 'req-1' });
    tracker.observe({ sessionUpdate: 'permission_pending', requestId: 'req-2' });
    assert.equal(tracker.isWaiting(), true);

    tracker.observe({ sessionUpdate: 'permission_resolved', requestId: 'req-1' });
    assert.equal(tracker.isWaiting(), true, 'second permission request is still pending');

    tracker.observe({ sessionUpdate: 'permission_resolved', requestId: 'req-2' });
    assert.equal(tracker.isWaiting(), false, 'all permission waits settled');
    assert.equal(tracker.waitKind(), 'idle');
  });
});

function emitGrokToolWaitSequence(emit, sessionId, toolCallId, sentinel, runningSentinel) {
  emit('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call', toolCallId, title: 'get_command_or_subagent_output' },
  });
  emit('session/update', { sessionId, update: { sessionUpdate: 'hook_execution', hookName: 'pre_tool' } });
  emit('session/update', { sessionId, update: { sessionUpdate: 'pending_interaction', toolCallId } });
  emit('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' },
  });
  emit('session/update', { sessionId, update: { sessionUpdate: 'interaction_resolved', toolCallId } });
  emit('session/update', { sessionId, update: { sessionUpdate: 'task_backgrounded', taskId: 'bg-1' } });
  emit('_x.ai/queue/changed', {
    sessionId,
    entries: [{ id: 'q1', text: sentinel }],
    runningText: runningSentinel,
  });
}

function attachGrokStdioResponder(clientStdin, agentStdout, sentinel, runningSentinel) {
  const handleLine = (line) => {
    if (!line) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      agentRespond(agentStdout, msg.id, INIT_RESULT);
    } else if (msg.method === 'session/new') {
      agentRespond(agentStdout, msg.id, { sessionId: 'grok-stdio-sess' });
    } else if (msg.method === 'session/prompt') {
      setImmediate(() => {
        emitGrokToolWaitSequence(
          (method, params) => agentNotify(agentStdout, method, params),
          'grok-stdio-sess',
          'tool-1',
          sentinel,
          runningSentinel,
        );
      });
    }
  };
  clientStdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) handleLine(line);
  });
}

describe('AcpClient (stdio) Grok Build lifecycle & log redaction (#1418)', () => {
  let client;

  afterEach(async () => {
    if (client) {
      await client.close().catch(() => {});
      client = null;
    }
  });

  it('preserves tool_wait across Grok lifecycle events, redacts _x.ai/queue/changed prompt text, and reports tool_wait TTL', async () => {
    const sentinel = 'GROK_PROMPT_SENTINEL_1418_DO_NOT_LOG';
    const runningSentinel = 'GROK_RUNNING_SENTINEL_1418_DO_NOT_LOG';
    const capturedLogChunks = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk, ...rest) => {
      capturedLogChunks.push(String(chunk));
      return origStdoutWrite(chunk, ...rest);
    };
    process.stderr.write = (chunk, ...rest) => {
      capturedLogChunks.push(String(chunk));
      return origStderrWrite(chunk, ...rest);
    };

    try {
      const { child, clientStdin, agentStdout } = createStdioMockChild();
      attachGrokStdioResponder(clientStdin, agentStdout, sentinel, runningSentinel);

      client = new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child });
      await client.initialize();
      await client.newSession();

      const events = [];
      let thrownError = null;
      try {
        for await (const event of client.promptStream('grok-stdio-sess', 'run background task', {
          idleWarningMs: 35,
          idleStallMs: 120,
          timeoutMs: 5000,
        })) {
          events.push(event);
        }
      } catch (err) {
        thrownError = err;
      }

      assert.ok(
        events.some((e) => e.update?.sessionUpdate === 'stream_tool_wait_warning'),
        'Grok lifecycle events must keep stream in tool_wait (stream_tool_wait_warning)',
      );
      assert.equal(
        events.filter((e) => e.update?.sessionUpdate === 'stream_idle_warning').length,
        0,
        'must not downgrade active tool wait to ordinary stream_idle_warning',
      );
      assert.ok(thrownError instanceof AcpStreamIdleError, `Expected AcpStreamIdleError, got ${thrownError}`);
      assert.equal(thrownError.code, 'STREAM_IDLE_STALL');
      assert.equal(thrownError.idleKind, 'tool_wait');
      assert.equal(thrownError.configuredIdleStallMs, 120);
      assert.match(thrownError.message, /\(tool_wait\)/);
      assert.equal(client.pendingRequestCount, 0, 'pending requests must converge to 0 after TTL termination');
      assert.equal(
        client.isSessionSafeForReuse('grok-stdio-sess'),
        false,
        'timed-out session must be marked unquiesced for lease retirement',
      );
      assert.equal(client.isSafeForSingleFlightReuse, false);

      const allLogs = capturedLogChunks.join('');
      assert.ok(!allLogs.includes(sentinel), 'log output must never include _x.ai/queue/changed entries[].text');
      assert.ok(!allLogs.includes(runningSentinel), 'log output must never include _x.ai/queue/changed runningText');
    } finally {
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
    }
  });
});

describe('AcpHttpStreamClient Grok Build parity (#1418)', () => {
  let server;
  let client;

  afterEach(async () => {
    if (client) {
      await client.close().catch(() => {});
      client = null;
    }
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    }
  });

  it('maintains parity with stdio for Grok lifecycle events and tool_wait TTL termination', async () => {
    server = await startJsonRpcServer((message, res) => {
      if (message.method === 'initialize') {
        return { jsonrpc: '2.0', id: message.id, result: INIT_RESULT };
      }
      if (message.method === 'session/new') {
        return { jsonrpc: '2.0', id: message.id, result: { sessionId: 'grok-http-sess' } };
      }
      if (message.method === 'session/cancel') {
        return { jsonrpc: '2.0', id: message.id, result: {} };
      }
      if (message.method === 'session/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        const writeNotif = (method, params) => {
          res.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
        };
        writeNotif('session/update', {
          sessionId: 'grok-http-sess',
          update: { sessionUpdate: 'tool_call', toolCallId: 'http-tool-1' },
        });
        writeNotif('session/update', {
          sessionId: 'grok-http-sess',
          update: { sessionUpdate: 'hook_execution', hookName: 'pre_tool' },
        });
        writeNotif('session/update', {
          sessionId: 'grok-http-sess',
          update: { sessionUpdate: 'pending_interaction', toolCallId: 'http-tool-1' },
        });
        writeNotif('session/update', {
          sessionId: 'grok-http-sess',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'http-tool-1', status: 'in_progress' },
        });
        writeNotif('session/update', {
          sessionId: 'grok-http-sess',
          update: { sessionUpdate: 'interaction_resolved', toolCallId: 'http-tool-1' },
        });
        writeNotif('_x.ai/queue/changed', {
          sessionId: 'grok-http-sess',
          entries: [{ id: 'q1', text: 'HTTP_SENTINEL_1418' }],
        });
        return undefined; // Keep stream open until configured idleStallMs fires
      }
      return { jsonrpc: '2.0', id: message.id, result: {} };
    });

    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { child, agentStdout } = createStdioMockChild();
    client = new AcpHttpStreamClient({
      command: 'fake-http-acp',
      args: [],
      cwd: '/tmp',
      spawnFn: () => {
        setImmediate(() => {
          agentStdout.write(`Listening on port ${address.port}\n`);
        });
        return child;
      },
    });
    await client.initialize();
    await client.newSession();

    const events = [];
    let thrownError = null;
    try {
      for await (const event of client.promptStream('grok-http-sess', 'run http background task', {
        idleWarningMs: 35,
        idleStallMs: 120,
        timeoutMs: 5000,
      })) {
        events.push(event);
      }
    } catch (err) {
      thrownError = err;
    }

    assert.ok(
      events.some((e) => e.update?.sessionUpdate === 'stream_tool_wait_warning'),
      'HTTP stream client must stay in tool_wait across Grok lifecycle events',
    );
    assert.equal(
      events.filter((e) => e.update?.sessionUpdate === 'stream_idle_warning').length,
      0,
      'HTTP stream client must not emit ordinary stream_idle_warning during tool wait',
    );
    assert.ok(thrownError instanceof AcpStreamIdleError);
    assert.equal(thrownError.code, 'STREAM_IDLE_STALL');
    assert.equal(thrownError.idleKind, 'tool_wait');
    assert.equal(thrownError.configuredIdleStallMs, 120);
    assert.equal(client.isSessionSafeForReuse('grok-http-sess'), false);
    assert.equal(client.isSafeForSingleFlightReuse, false);
  });

  it('emits paired permission_resolved after local permission policy finishes on HTTP and stdio, leaving subsequent silence idle', async () => {
    // 1. HTTP stream path: request_permission resolves locally -> silence reports idle (not tool_wait)
    server = await startJsonRpcServer((message, res) => {
      if (message.method === 'initialize') {
        return { jsonrpc: '2.0', id: message.id, result: INIT_RESULT };
      }
      if (message.method === 'session/new') {
        return { jsonrpc: '2.0', id: message.id, result: { sessionId: 'http-perm-sess' } };
      }
      if (message.method === 'session/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 'perm-http-1',
            method: 'session/request_permission',
            params: {
              sessionId: 'http-perm-sess',
              options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
              toolCall: { title: 'echo ok' },
            },
          })}\n`,
        );
        return undefined; // Silent after permission resolves, no active tool_call
      }
      return { jsonrpc: '2.0', id: message.id, result: {} };
    });

    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { child, agentStdout } = createStdioMockChild();
    client = new AcpHttpStreamClient({
      command: 'fake-http-acp',
      args: [],
      cwd: '/tmp',
      spawnFn: () => {
        setImmediate(() => {
          agentStdout.write(`Listening on port ${address.port}\n`);
        });
        return child;
      },
    });
    await client.initialize();
    await client.newSession();

    const httpEvents = [];
    let httpErr = null;
    try {
      for await (const event of client.promptStream('http-perm-sess', 'perm then silent', {
        idleWarningMs: 35,
        idleStallMs: 120,
        timeoutMs: 5000,
      })) {
        httpEvents.push(event);
      }
    } catch (err) {
      httpErr = err;
    }

    assert.ok(httpEvents.some((e) => e.sessionUpdate === 'permission_pending'));
    assert.ok(httpEvents.some((e) => e.sessionUpdate === 'permission_resolved'));
    assert.ok(httpErr instanceof AcpStreamIdleError);
    assert.equal(httpErr.idleKind, 'idle', 'HTTP silence after permission_resolved with no tool must report idle');

    // 2. Stdio path: JSON-RPC request_permission with id resolves locally -> silence reports idle
    const stdioMock = createStdioMockChild();
    stdioMock.clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          agentRespond(stdioMock.agentStdout, msg.id, INIT_RESULT);
        } else if (msg.method === 'session/new') {
          agentRespond(stdioMock.agentStdout, msg.id, { sessionId: 'stdio-perm-sess' });
        } else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            stdioMock.agentStdout.push(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: 'perm-stdio-1',
                method: 'session/request_permission',
                params: {
                  sessionId: 'stdio-perm-sess',
                  options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
                  toolCall: { title: 'echo ok' },
                },
              })}\n`,
            );
          });
        }
      }
    });

    const stdioClient = new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => stdioMock.child });
    await stdioClient.initialize();
    await stdioClient.newSession();
    const stdioEvents = [];
    let stdioErr = null;
    try {
      for await (const event of stdioClient.promptStream('stdio-perm-sess', 'perm then silent', {
        idleWarningMs: 35,
        idleStallMs: 120,
        timeoutMs: 5000,
      })) {
        stdioEvents.push(event);
      }
    } catch (err) {
      stdioErr = err;
    } finally {
      await stdioClient.close().catch(() => {});
    }

    assert.ok(stdioEvents.some((e) => e.sessionUpdate === 'permission_pending'));
    assert.ok(stdioEvents.some((e) => e.sessionUpdate === 'permission_resolved'));
    assert.ok(stdioErr instanceof AcpStreamIdleError);
    assert.equal(stdioErr.idleKind, 'idle', 'Stdio silence after permission_resolved with no tool must report idle');
  });
});
