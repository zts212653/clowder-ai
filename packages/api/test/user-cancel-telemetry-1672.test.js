/**
 * Regression tests for #1672:
 * - AcpClient.cancelSession settles pending session/prompt with AcpSessionCancelledError
 *   and logs at info level (no level-50 "ACP sendRequest: rejected" error log)
 * - Expected user_cancel / cancel_all in invokeSingleCat records OTel status="canceled"
 *   instead of status="error", so BurnRateMonitor does not fire false error-rate alerts
 * - Unexpected aborts and real errors still record status="error"
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it, mock } from 'node:test';
import { metrics } from '@opentelemetry/api';
import { AcpClient, AcpSessionCancelledError } from '../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { agentServiceGeneration } from '../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { BurnRateMonitor } from '../dist/infrastructure/telemetry/burn-rate-monitor.js';

const INIT_RESULT = {
  protocolVersion: 1,
  authMethods: [],
  agentInfo: { name: 'test-acp', title: 'Test ACP Agent', version: '1.0.0' },
  agentCapabilities: { loadSession: true },
};

function createStdioMockChild() {
  const agentStdout = new PassThrough();
  const agentStderr = new PassThrough();
  const clientStdin = new PassThrough();
  const ee = new EventEmitter();
  const child = {
    pid: 61672,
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

function writeJsonLine(stream, payload) {
  stream.write(`${JSON.stringify(payload)}\n`);
}

function handleMockCancelAgentLine(agentStdout, line) {
  if (!line) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    writeJsonLine(agentStdout, { jsonrpc: '2.0', id: msg.id, result: INIT_RESULT });
  } else if (msg.method === 'session/new') {
    writeJsonLine(agentStdout, { jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cancel-1672-sess' } });
  } else if (msg.method === 'session/prompt') {
    setImmediate(() => {
      writeJsonLine(agentStdout, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'cancel-1672-sess',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } },
        },
      });
    });
  }
}

describe('#1672: expected user cancellation does not log ACP level-50 errors or inflate error rate', () => {
  let tempRoot;
  let savedAuditDir;
  let invokeSingleCat;

  before(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'user-cancel-1672-'));
    savedAuditDir = process.env.AUDIT_LOG_DIR;
    process.env.AUDIT_LOG_DIR = join(tempRoot, 'audit');

    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    const { resolveInvocationCapacitySnapshot } = await import(
      '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js'
    );
    const invokeSingleCatRaw = mod.invokeSingleCat;

    invokeSingleCat = (deps, params) =>
      (async function* () {
        const service = {
          ...params.service,
          contextCapability: () => ({
            provider: 'test',
            carrier: 'test_stream',
            reportsRuntimeWindow: true,
            authoritativeUsage: true,
            nativeWindowControl: false,
            nativeCompressionControl: false,
            observesCompression: false,
            reason: '#1672 test double',
          }),
        };
        agentServiceGeneration(service, params.service);
        const capacitySnapshot = await resolveInvocationCapacitySnapshot({
          catId: params.catId,
          threadId: params.threadId,
          service,
          sessionChainStore: deps.sessionChainStore,
        });
        yield* invokeSingleCatRaw(deps, { ...params, service, capacitySnapshot });
      })();
  });

  after(async () => {
    if (savedAuditDir === undefined) delete process.env.AUDIT_LOG_DIR;
    else process.env.AUDIT_LOG_DIR = savedAuditDir;
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('AcpClient.cancelSession settles pending prompt without emitting level-50 ACP sendRequest: rejected', async () => {
    const capturedLogs = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk, ...rest) => {
      capturedLogs.push(String(chunk));
      return origStdoutWrite(chunk, ...rest);
    };
    process.stderr.write = (chunk, ...rest) => {
      capturedLogs.push(String(chunk));
      return origStderrWrite(chunk, ...rest);
    };

    const { child, clientStdin, agentStdout } = createStdioMockChild();
    clientStdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        handleMockCancelAgentLine(agentStdout, line);
      }
    });

    const client = new AcpClient({ command: 'fake', args: [], cwd: '/tmp', spawnFn: () => child });
    try {
      await client.initialize();
      await client.newSession();

      const iter = client.promptStream('cancel-1672-sess', 'hello', { idleStallMs: 5000, timeoutMs: 5000 });
      const first = await iter.next();
      assert.equal(first.value?.update?.sessionUpdate, 'agent_message_chunk');

      client.cancelSession('cancel-1672-sess');

      let thrown = null;
      try {
        for (;;) {
          const next = await iter.next();
          if (next.done) break;
        }
      } catch (err) {
        thrown = err;
      }

      assert.ok(thrown instanceof AcpSessionCancelledError, `Expected AcpSessionCancelledError, got ${thrown}`);
      assert.equal(client.pendingRequestCount, 0);
      assert.equal(client.isSessionSafeForReuse('cancel-1672-sess'), false);

      const errorLines = capturedLogs
        .join('')
        .split('\n')
        .filter((line) => line.includes('"level":50') && line.includes('ACP sendRequest: rejected'));
      assert.deepEqual(errorLines, [], 'Expected zero level-50 ACP sendRequest: rejected logs on session cancel');
    } finally {
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
      await client.close().catch(() => {});
    }
  });

  it('invokeSingleCat records status="canceled" on user_cancel so BurnRateMonitor does not alert', async () => {
    const { AGENT_ID, STATUS } = await import('../dist/infrastructure/telemetry/genai-semconv.js');
    const recordedStatuses = [];
    const noopInstrument = { add() {}, record() {}, addCallback() {}, removeCallback() {} };
    metrics.disable();
    metrics.setGlobalMeterProvider({
      getMeter() {
        return {
          createCounter(name) {
            if (name === 'cat_cafe.invocation.completed') {
              return {
                add(value, attrs) {
                  if (attrs?.[AGENT_ID] === 'opus') {
                    recordedStatuses.push({ value, status: attrs[STATUS] });
                  }
                },
              };
            }
            return noopInstrument;
          },
          createHistogram: () => noopInstrument,
          createUpDownCounter: () => noopInstrument,
          createObservableGauge: () => noopInstrument,
          createObservableCounter: () => noopInstrument,
          createObservableUpDownCounter: () => noopInstrument,
          createGauge: () => noopInstrument,
          addBatchObservableCallback() {},
          removeBatchObservableCallback() {},
        };
      },
    });

    let counter = 0;
    const deps = {
      registry: {
        create: () => ({ invocationId: `inv-1672-${++counter}`, callbackToken: `tok-1672-${counter}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        store: async () => {},
        delete: async () => {},
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
      contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
    };

    try {
      for (let i = 0; i < 4; i++) {
        const controller = new AbortController();
        const gen = invokeSingleCat(deps, {
          userId: 'user-1',
          catId: 'opus',
          threadId: `thread-1672-${i}`,
          prompt: 'hello',
          signal: controller.signal,
          isLastCat: true,
          service: {
            async *invoke(_prompt, opts) {
              yield { type: 'text', catId: 'opus', content: 'partial', timestamp: Date.now() };
              await new Promise((resolve) => {
                opts?.signal?.addEventListener('abort', resolve, { once: true });
              });
            },
          },
        });
        let sawText = false;
        for (;;) {
          const step = await gen.next();
          if (step.done) break;
          if (step.value?.type === 'text') {
            sawText = true;
            break;
          }
        }
        assert.equal(sawText, true);
        controller.abort('user_cancel');
        await gen.return(undefined);
      }

      assert.equal(recordedStatuses.length, 4);
      assert.ok(
        recordedStatuses.every((entry) => entry.status === 'canceled'),
        `Expected all user_cancel invocations to record status="canceled", got ${JSON.stringify(recordedStatuses)}`,
      );

      // Feed recorded metrics into BurnRateMonitor — canceled invocations must not fire error-rate alert
      const canceledTotal = recordedStatuses.filter((e) => e.status === 'canceled').length;
      const errorTotal = recordedStatuses.filter((e) => e.status === 'error').length;
      const alerts = [];
      const monitor = new BurnRateMonitor({
        getMetricsText: () =>
          [
            `cat_cafe_invocation_completed_total{cat_cafe_agent_id="opus",cat_cafe_status="canceled"} ${canceledTotal}`,
            `cat_cafe_invocation_completed_total{cat_cafe_agent_id="opus",cat_cafe_status="error"} ${errorTotal}`,
          ].join('\n'),
        onAlert: (a) => alerts.push(a),
        thresholds: { errorRate: 0.3, p95LatencyS: 60, activeInvocations: 20 },
        debounceCount: 3,
      });
      await monitor.check();
      await monitor.check();
      await monitor.check();
      assert.deepEqual(alerts, [], 'Expected zero BurnRateMonitor alerts for user_cancel runs');
    } finally {
      metrics.disable();
    }
  });
});
