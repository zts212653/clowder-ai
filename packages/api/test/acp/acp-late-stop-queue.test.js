import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { catRegistry } from '@cat-cafe/shared';
import { InvocationTracker } from '../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { invokeSingleCat } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { QueueProcessor } from '../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { lifecycleResponseIdempotencyKey } from '../../dist/domains/cats/services/agents/invocation/response-draft-settlement.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { createAcpStdioSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-session-provider.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { queueRoutes } from '../../dist/routes/queue.js';
import { taskNativeCallbackFixture } from '../helpers/task-native-callback-fixture.js';

const providerFixture = fileURLToPath(new URL('../fixtures/codeagent-mock.mjs', import.meta.url));

async function until(predicate, description) {
  const deadline = Date.now() + 4000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

async function exerciseLateExit(t, bridged, failedWrite) {
  const f = await taskNativeCallbackFixture(t);
  const cats = catRegistry.getAllConfigs();
  catRegistry.reset();
  for (const [id, config] of Object.entries(cats))
    catRegistry.register(id, id === 'codex' ? { ...config, mcpSupport: false } : config);
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(cats)) catRegistry.register(id, config);
  });
  const stateDir = await mkdtemp(join(tmpdir(), 'clowder-acp-late-stop-'));
  const tracker = new InvocationTracker();
  let oldAuth;
  const createAuth = f.registry.create.bind(f.registry);
  f.registry.create = async (...args) => {
    const auth = await createAuth(...args);
    if (args[1] === 'codex') oldAuth = auth;
    return auth;
  };
  let child;
  let carrierStarts = 0;
  let signalChild;
  let childExit;
  const signals = [];
  const pool = createAcpStdioLeases({
    lifetime: t.signal,
    idleTtlMs: 1000,
    maxProcesses: 1,
    multiplex: false,
    createClient: () =>
      new AcpClient({
        command: process.execPath,
        args: [providerFixture, '--state-dir', stateDir],
        cwd: stateDir,
        spawnFn(command, args, options) {
          carrierStarts++;
          if (child) return spawn(command, args, { ...options, windowsHide: true });
          child = spawn(command, args, { ...options, windowsHide: true });
          const write = child.stdin.write.bind(child.stdin);
          child.stdin.write = (chunk, ...args) =>
            String(chunk).includes('"method":"session/cancel"') || write(chunk, ...args);
          childExit = once(child, 'exit');
          signalChild = child.kill.bind(child);
          // Hold the native signal past the timeout to reproduce the observed late exit.
          child.kill = (signal) => {
            signals.push(signal);
            return false;
          };
          return child;
        },
      }),
  });
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) signalChild();
      await childExit;
      await pool.stop();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const native = createAcpStdioSessionProvider({
    config: { id: 'codex', clientId: 'acp', defaultModel: '', mcpSupport: false },
    projectRoot: process.cwd(),
    model: '',
    acpConfig: () => ({ command: process.execPath, startupArgs: [] }),
    lifetime: t.signal,
    leases: pool,
    assertCurrent() {},
  });
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'local.acp-late-stop-fixture', contributionId: 'agent' };
  registry.register(ref, () => native);
  const oldService = bridged
    ? new RegisteredSessionAgentService({ catId: 'codex', ref, registry })
    : new AgentSessionBridgeService({
        catId: 'codex',
        provider: native,
        passHostOptions: true,
        resolveHostSession: (options) => ({
          sessionId: options.hostSessionId,
          resumeNativeSessionId: options.sessionId,
        }),
      });
  const sessionChainStore = new SessionChainStore();
  const starts = [];
  const errors = [];
  const emitted = [];
  const router = {
    async resolveExplicitTargets(targets) {
      return targets;
    },
    async resolveConversationTargetsAtAdmission(targets) {
      return targets;
    },
    async ackCollectedCursors() {},
    async *routeExecution(userId, prompt, threadId, sourceId, targets, _intent, options) {
      const catId = targets[0];
      starts.push({ catId, sourceId });
      const service =
        catId === 'codex'
          ? oldService
          : {
              async *invoke() {
                yield { type: 'done', catId, timestamp: Date.now() };
              },
            };
      yield* invokeSingleCat(
        {
          registry: f.registry,
          messageStore: f.messages,
          turnExecutionStore: f.turns,
          sessionChainStore,
          ordinaryTaskHandoffs: f.handoffs,
          apiUrl: 'http://fixture.invalid',
          sessionManager: {
            async get() {},
            async getOrCreate() {
              return {};
            },
            async store() {},
            async delete() {},
            resolveWorkingDirectory() {
              return process.cwd();
            },
          },
        },
        {
          catId,
          userId,
          threadId,
          prompt,
          service,
          isLastCat: true,
          signal: options.signalForCat?.(catId) ?? options.signal,
          parentInvocationId: options.parentInvocationId,
          a2aTriggerMessageId: sourceId,
          executionCausal: { triggerMessageId: sourceId },
          onLifecycleInvocationStarted: options.onLifecycleInvocationStarted,
        },
      );
    },
  };
  const processor = new QueueProcessor({
    queue: f.queue,
    invocationTracker: tracker,
    invocationRecordStore: f.invocationRecords,
    router,
    messageStore: f.messages,
    turnExecutionStore: f.turns,
    taskStore: f.tasks,
    ordinaryTaskHandoffs: f.handoffs,
    socketManager: {
      broadcastAgentMessage(message) {
        emitted.push(message);
      },
      broadcastToRoom() {},
      emitToUser() {},
    },
    log: {
      info() {},
      warn() {},
      error(fields) {
        errors.push(fields.err?.message);
      },
    },
  });
  await f.app.register(queueRoutes, {
    threadStore: f.threads,
    invocationQueue: f.queue,
    invocationTracker: tracker,
    invocationRecordStore: f.invocationRecords,
    queueProcessor: processor,
    turnExecutionStore: f.turns,
    messageStore: f.messages,
    socketManager: { broadcastAgentMessage() {} },
  });
  const wakes = [];
  f.handoffs.deps.onExecutionReleased = (threadId) => {
    wakes.push(threadId);
    return processor.requestDrain(threadId);
  };
  const first = await f.send({ content: '#wait', targetCats: ['codex'] });
  assert.equal(first.statusCode, 200, first.body);
  await processor.requestDrain(f.home.id);
  await until(() => emitted.some((message) => message.content === 'waiting'), 'fixture ACP prompt did not start');
  const old = f.tasks.get(f.task.id).executionRef;
  assert.ok(f.turns.get(old.invocationId)?.providerStartedAt);
  const next = await f.app.inject({
    method: 'POST',
    url: '/api/callbacks/post-message',
    headers: { 'x-invocation-id': oldAuth.invocationId, 'x-callback-token': oldAuth.callbackToken },
    payload: {
      content: 'continue after close',
      targetCats: ['opus'],
      clientMessageId: 'late-handoff-successor',
      action: f.action,
    },
  });
  assert.equal(next.statusCode, 200, next.body);
  await processor.requestDrain(f.home.id);
  const stop = await f.app.inject({
    method: 'POST',
    url: `/api/threads/${f.home.id}/executions/live/${old.parentInvocationId}/cancel`,
    headers: { 'x-cat-cafe-user': 'native-user' },
    payload: { catId: 'codex', expectedInvocationId: old.invocationId },
  });
  assert.equal(stop.statusCode, 202, stop.body);
  assert.equal(stop.json().cancellationRequested, true);
  await until(() => signals.includes('SIGKILL'), 'the ACP carrier did not reach forced shutdown');
  await until(
    () =>
      emitted.some((message) => message.providerTeardown === 'unconfirmed') ||
      errors.some((error) => error?.includes('forced shutdown')),
    'expected an unconfirmed stop before native exit',
  );
  assert.equal(f.turns.get(old.invocationId).providerTeardownAt, undefined);
  assert.equal(f.tasks.get(f.task.id)?.executionRef?.invocationId, old.invocationId);
  assert.deepEqual(wakes, []);
  assert.equal(starts.length, 1);

  assert.equal((await f.invocationRecords.get(old.parentInvocationId)).status, 'running');
  assert.equal(processor.hasProcessingSlotReservation(f.home.id, 'codex', old.parentInvocationId), true);
  assert.equal(child.exitCode, null);
  const replyKey = lifecycleResponseIdempotencyKey(old.invocationId);
  const originalReply = await f.messages.getByIdempotencyKey('native-user', f.home.id, replyKey);
  assert.ok(originalReply);
  let writeAttempts = 0;
  if (failedWrite) {
    const store = failedWrite === 'commitLifecycleResponseTerminal' ? f.messages : f.turns;
    const write = store[failedWrite].bind(store);
    t.mock.method(store, failedWrite, (id, value, ...rest) => {
      const oldTurnWrite = id === old.invocationId || value?.invocationId === old.invocationId;
      if (oldTurnWrite && ++writeAttempts === 1) throw new Error('transient original Stop write failure');
      return write(id, value, ...rest);
    });
  }
  const exitRequestedAt = Date.now();
  signalChild();
  await childExit;
  await until(
    async () => starts.length === 2 && (await f.invocationRecords.get(old.parentInvocationId)).status !== 'running',
    'late native exit never settled the original Queue and Task',
  );
  const ended = f.turns.get(old.invocationId);
  assert.equal(ended.status, 'canceled');
  assert.equal(ended.terminalReason, 'user_cancel');
  assert.ok(ended.providerTeardownAt >= exitRequestedAt);
  assert.equal((await f.invocationRecords.get(old.parentInvocationId)).status, 'canceled');
  assert.equal(processor.hasProcessingSlotReservation(f.home.id, 'codex', old.parentInvocationId), false);
  const reply = await f.messages.getByIdempotencyKey('native-user', f.home.id, replyKey);
  assert.equal(reply.id, originalReply.id);
  assert.equal(ended.providerTeardownEvidence?.execution.invocationId, old.invocationId);
  assert.equal(
    (await f.turns.listResponsePending()).some((turn) => turn.invocationId === old.invocationId),
    false,
  );
  assert.equal(carrierStarts, 1);
  assert.equal(reply.lifecycle.status, 'canceled');
  assert.equal(reply.lifecycle.reason, 'user_cancel');
  assert.equal(reply.content, '');
  if (failedWrite) assert.ok(writeAttempts >= 2, 'the same original write must be retried');
  assert.equal(starts[1].sourceId, next.json().messageId);
  assert.equal(f.tasks.get(f.task.id)?.ownerCatId, 'opus');
  assert.equal(f.tasks.get(f.task.id)?.ownerRevision, 1);
  await processor.requestDrain(f.home.id);
  assert.equal(starts.length, 2);

  const replacement = await pool.acquire(undefined, t.signal);
  assert.notEqual(replacement.client.pid, child.pid);
  await replacement.release();
}

for (const bridged of [false, true]) {
  test(
    `late native ACP exit settles the accepted Stop and wakes the next work once, bridged=${bridged}`,
    { timeout: 25_000 },
    (t) => exerciseLateExit(t, bridged),
  );
}

for (const failedWrite of ['recordProviderTeardown', 'transitionTerminal', 'commitLifecycleResponseTerminal']) {
  test(`late native ACP exit retries a transient ${failedWrite} failure`, { timeout: 25_000 }, (t) =>
    exerciseLateExit(t, false, failedWrite),
  );
}
