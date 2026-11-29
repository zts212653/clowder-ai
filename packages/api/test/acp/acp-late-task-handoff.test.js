import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { InvocationTracker } from '../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { invokeSingleCat } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { QueueProcessor } from '../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpProcessPool } from '../../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js';
import { AcpChildExitTimeout } from '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-child-shutdown.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { AcpSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/acp-session-provider.js';
import { taskNativeCallbackFixture } from '../helpers/task-native-callback-fixture.js';

const providerFixture = fileURLToPath(new URL('../fixtures/codeagent-mock.mjs', import.meta.url));

async function until(predicate, description) {
  const deadline = Date.now() + 4000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

async function exerciseLateExit(t, { bridged = false, running = false, mismatch } = {}) {
  const f = await taskNativeCallbackFixture(t);
  const tracker = new InvocationTracker();
  let oldAuth;
  const createAuth = f.registry.create.bind(f.registry);
  f.registry.create = async (...args) => {
    const auth = await createAuth(...args);
    if (args[1] === 'codex') oldAuth = auth;
    return auth;
  };
  let client, child;
  let signalChild;
  let childExit;
  const signals = [];
  const pool = new AcpProcessPool(
    { idleTtlMs: 1000 },
    { supportsMultiplexing: false },
    () =>
      (client = new AcpClient({
        command: process.execPath,
        args: [providerFixture, '--state-dir', process.env.USERPROFILE],
        cwd: process.env.USERPROFILE,
        spawnFn(command, args, options) {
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
      })),
  );
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) signalChild();
    await childExit;
    await pool.closeAll();
  });
  const native = new AcpAgentService({
    catId: 'codex',
    pool,
    poolKey: { projectPath: process.cwd(), providerProfile: 'late-task' },
    projectRoot: process.cwd(),
    providerName: 'fixture',
    modelName: 'fixture',
  });
  const oldService = bridged
    ? new AgentSessionBridgeService({
        catId: 'codex',
        provider: new AcpSessionProvider({ catId: 'codex', service: native }),
        passHostOptions: true,
        resolveHostSession: () => ({ sessionId: 'old-host-session' }),
      })
    : native;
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
  tracker.cancelExact(f.home.id, 'codex', old.parentInvocationId, 'native-user', 'user_cancel');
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

  const previous = running
    ? undefined
    : f.turns.transitionTerminal(old.invocationId, {
        status: 'interrupted',
        terminalReason: 'process_restart',
        endedAt: Date.now(),
      }).record;
  assert.equal(child.exitCode, null, 'an unconfirmed stop keeps the real process alive');
  const foreignChild = new ChildProcess();
  assert.equal(client.ownsShutdownTimeout(new AcpChildExitTimeout(Promise.resolve(), child.pid, foreignChild)), false);
  assert.equal(client.ownsShutdownTimeout(new AcpChildExitTimeout(Promise.resolve(), child.pid)), false);
  if (mismatch) {
    const get = f.turns.get.bind(f.turns);
    let checked = false;
    f.turns.get = (id) => {
      const record = get(id);
      if (id !== old.invocationId || !record) return record;
      checked = true;
      return { ...record, [mismatch]: 'different-' + mismatch };
    };
    signalChild();
    await childExit;
    await until(() => checked, 'late proof did not reach the identity check');
    assert.equal(get(old.invocationId).providerTeardownAt, undefined);
    assert.equal(get(old.invocationId).providerTeardownEvidence, undefined);
    assert.equal(f.tasks.get(f.task.id).executionRef.invocationId, old.invocationId);
    assert.equal(f.tasks.get(f.task.id).ownerRevision, 0);
    assert.equal(starts.length, 1);
    assert.deepEqual(wakes, []);
    return;
  }

  signalChild();
  const [code, signal] = await childExit;
  await until(() => starts.length === 2, 'late native exit never released the original Task');
  const ended = f.turns.get(old.invocationId);
  assert.ok(ended.providerTeardownAt);
  const proof = ended.providerTeardownEvidence;
  assert.deepEqual(proof.execution, {
    invocationId: old.invocationId,
    parentInvocationId: old.parentInvocationId,
    threadId: f.home.id,
    userId: 'native-user',
    catId: 'codex',
    startedAt: ended.startedAt,
  });
  assert.equal(proof.kind, 'acp_child_exit');
  assert.deepEqual([proof.code, proof.signal], [code, signal]);
  assert.equal(proof.hostGeneration, `api:${Math.trunc(performance.timeOrigin)}:${process.pid}`);
  assert.ok(proof.leaseId && proof.carrierGeneration);
  assert.ok(proof.carrierStartedAt <= proof.exitedAt);
  assert.equal(proof.exitedAt, ended.providerTeardownAt);
  if (previous) {
    assert.deepEqual(
      [ended.status, ended.terminalReason, ended.endedAt],
      [previous.status, previous.terminalReason, previous.endedAt],
    );
  } else {
    assert.equal(ended.status, 'interrupted');
    assert.equal(ended.terminalReason, 'provider_exited_without_terminal');
  }
  assert.equal(starts[1].sourceId, next.json().messageId);
  assert.equal(f.tasks.get(f.task.id)?.ownerCatId, 'opus');
  assert.equal(f.tasks.get(f.task.id)?.ownerRevision, 1);
  await processor.requestDrain(f.home.id);
  assert.equal(starts.length, 2);
}

test(
  'real late ACP carrier exit preserves an already-ended child and wakes its Task handoff once',
  { timeout: 20000 },
  (t) => exerciseLateExit(t),
);
test(
  'the ACP session bridge preserves real late exit evidence for the original running child',
  { timeout: 20000 },
  (t) => exerciseLateExit(t, { bridged: true, running: true }),
);
for (const mismatch of ['parentInvocationId', 'invocationId', 'userId', 'startedAt']) {
  test('real late ACP carrier exit cannot release a different ' + mismatch, { timeout: 20000 }, (t) =>
    exerciseLateExit(t, { mismatch }),
  );
}
