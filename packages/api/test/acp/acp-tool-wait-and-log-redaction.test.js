/**
 * Regression tests for #1418:
 * - Tool-call ID lifecycle tracking in the Host stdio AcpClient
 * - Vendor/lifecycle notifications (`hook_execution`, `pending_interaction`,
 *   `interaction_resolved`, `task_backgrounded`, `_x.ai/queue/changed`) must not
 *   clear active tool-wait state
 * - Raw vendor/unclassified notification bodies never leak prompt text into logs
 * - Configured idle TTL preserves `idleKind: 'tool_wait'` vs `'idle'` truth
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it, mock } from 'node:test';

const { AcpClient, AcpStreamIdleError } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js'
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

  it('pairs a numeric zero permission ID with its actual asynchronous response', async () => {
    const { child, clientStdin, agentStdout } = createStdioMockChild();
    const decision = Promise.withResolvers();
    let promptId;
    clientStdin.on('data', (chunk) => {
      const msg = JSON.parse(chunk.toString());
      if (msg.method === 'initialize') agentRespond(agentStdout, msg.id, INIT_RESULT);
      if (msg.method === 'session/new') agentRespond(agentStdout, msg.id, { sessionId: 'permission' });
      if (msg.method === 'session/prompt') {
        promptId = msg.id;
        agentStdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/request_permission',
            id: 0,
            params: { sessionId: 'permission', options: [] },
          }) + '\n',
        );
      }
    });
    client = new AcpClient({
      command: 'fake',
      args: [],
      cwd: '/tmp',
      spawnFn: () => child,
      permissionHandler: async (_, respond) => {
        await decision.promise;
        respond({ cancelled: true });
      },
    });
    await client.initialize();
    await client.newSession();
    const events = [];
    for await (const event of client.promptStream('permission', 'hello', {
      idleWarningMs: 35,
      idleStallMs: 1500,
      timeoutMs: 3000,
    })) {
      const { sessionUpdate, requestId } = event.update;
      events.push([sessionUpdate, requestId]);
      if (sessionUpdate === 'stream_tool_wait_warning') decision.resolve();
      if (sessionUpdate === 'permission_resolved') agentRespond(agentStdout, promptId, { stopReason: 'end_turn' });
    }
    assert.deepEqual(events.slice(0, 3), [
      ['permission_pending', '0'],
      ['stream_tool_wait_warning', undefined],
      ['permission_resolved', '0'],
    ]);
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
