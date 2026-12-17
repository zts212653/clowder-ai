import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationTracker } from '../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { AcpStreamIdleError } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { routeSerial } from '../../dist/domains/cats/services/agents/routing/route-serial.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { HostProviderLaunchRejected } from '../../dist/domains/cats/services/agents/session-contract/types.js';
import { InvocationRecordStore } from '../../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';
import { bundledAgentRegistry } from './bundled-agent-registry.js';
import { canonicalTestMessageInput, canonicalTestQueueInput } from './message-from-fixtures.js';
import { routingJourneyDeps } from './routing-journey-deps.js';

const pluginId = 'official.agent-dsh';
const contributionId = 'dsh';
const cwd = process.cwd();
const role = 'dsh-fixture';
export const saved = Object.freeze({
  projectRoot: cwd,
  config: Object.freeze({
    command: 'dsh.cmd',
    startupArgs: ['--profile', 'acp', '--patch', 'fixture.yml'],
    transport: 'stdio',
  }),
  environment: Object.freeze({ DSH_HOME: cwd }),
});

export function fixture(
  t,
  {
    closeFails = false,
    useSavedRole = true,
    nativeSessions = [],
    catId = role,
    answer,
    localArchive = false,
    idleFailure = false,
  } = {},
) {
  const activation = new AbortController();
  t.after(() => activation.abort());
  const calls = [];
  const seen = [];
  const workerResumes = [];
  const workerTurns = [];
  const sessions = new Map();
  const ref = { pluginId, contributionId };
  const registry = localArchive
    ? bundledAgentRegistry({
        ref,
        pluginInstanceId: 'dsh-instance',
        packageRoot: cwd,
        lifetime: activation.signal,
        localArchive,
      })
    : new SessionImplementationRegistry();
  const provider = createAgentAdapterSessionProvider(async (action, input, signal, scope) => {
    if (action === 'describe') {
      return {
        title: 'DeepSeek Harness',
        input: { readReceipt: true, completionReceipt: true, inspect: true },
      };
    }
    if (action === 'release') {
      if (sessions.delete(input.sessionId)) calls.push(['close']);
      return { ok: true };
    }
    if (action === 'startTurn') {
      if (scope.hostOptions?.contentBlocks?.some((block) => block.type !== 'text'))
        throw new HostProviderLaunchRejected('DeepSeek Harness Desktop ACP 仅支持文本');
      workerTurns.push(input.invocationId);
      return (async function* () {
        signal.throwIfAborted();
        let nativeId = sessions.get(input.sessionId);
        if (!nativeId) {
          nativeId = scope.nativeSessionId;
          assert.ok(nativeSessions.includes(nativeId));
          calls.push(['resume', nativeId]);
          sessions.set(input.sessionId, nativeId);
        }
        calls.push(['prompt', nativeId, input.prompt]);
        if (idleFailure && input.prompt.includes('fixture idle')) {
          const error = new AcpStreamIdleError(nativeId, 90_018, 0, 90_000);
          sessions.delete(input.sessionId);
          calls.push(['close']);
          scope.recordNativeExitDetail({ code: 'stream_idle_stall', message: error.message });
          yield { type: 'done', outcome: 'failed' };
          return;
        }
        if (answer) yield { type: 'output', text: answer };
        yield { type: 'done', outcome: 'completed' };
      })();
    }
    assert.equal(action, 'openSession');
    if (scope.hostOptions?.contentBlocks?.some((block) => block.type !== 'text'))
      throw new HostProviderLaunchRejected('DeepSeek Harness Desktop ACP 仅支持文本');
    workerResumes.push(input.resume);
    const nativeId = input.resume?.nativeSessionId;
    seen.push({ nativeId, policy: scope.resumePolicy, saved: scope.hostOptions?.registeredAcpLaunch });
    if (nativeId) {
      calls.push(['resume', nativeId]);
      if (!nativeSessions.includes(nativeId)) {
        calls.push(['close']);
        if (closeFails && scope.resumePolicy !== 'fail')
          throw new Error('ACP process did not exit after forced shutdown');
        return { ok: false, code: 'resume_unavailable', reason: 'DeepSeek Harness could not open the native session' };
      }
    } else {
      calls.push(['new']);
    }
    const bound = nativeId ?? 'replacement';
    sessions.set(input.sessionId, bound);
    return { ok: true, binding: { state: 'bound', nativeSessionId: bound } };
  }, activation.signal);
  if (!localArchive) {
    registry.register(ref, () =>
      Object.assign(provider, { requiresExactSavedResume: (options) => Boolean(options.registeredAcpLaunch) }),
    );
  }
  const options = {
    invocationId: 'fixture-turn',
    hostSessionId: 'fixture-host',
    workingDirectory: cwd,
    ...(useSavedRole ? { registeredAcpLaunch: saved } : {}),
  };
  const service = new RegisteredSessionAgentService({ catId, ref, registry });
  return { calls, seen, workerResumes, workerTurns, service, provider: registry.resolve(ref, { catId }), options };
}

export function savedNativeQueueProvider(f) {
  return {
    cancellationMode: 'drain',
    invoke(prompt, options) {
      const { invocationId, signal } = options;
      // The reusable routing fixture seeds a Claude role. The native DSH member uses its saved launch without an account override.
      return f.service.invoke(prompt, {
        ...options,
        ...f.options,
        invocationId,
        signal,
        executionAccount: undefined,
        sessionId: 'original',
      });
    },
  };
}

export function startDshQueue(provider, threadId, owner) {
  const { deps } = routingJourneyDeps(undefined, undefined, provider);
  const queue = new InvocationQueue();
  const messageStore = new MessageStore();
  deps.messageStore = messageStore;
  const invocationRecordStore = new InvocationRecordStore();
  let parentId;
  const processor = new QueueProcessor({
    queue,
    messageStore,
    invocationRecordStore,
    invocationTracker: new InvocationTracker(),
    turnExecutionStore: deps.invocationDeps.turnExecutionStore,
    router: {
      resolveExplicitTargets: async (targets) => targets,
      async *routeExecution(userId, message, threadId, _intent, targets, _context, options) {
        parentId = options.parentInvocationId;
        yield* routeSerial(deps, targets, message, userId, threadId, options);
      },
      ackCollectedCursors: async () => {},
    },
    socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
    log: { info() {}, warn() {}, error() {} },
  });
  const send = async (sourceId, content, contentBlocks) => {
    const entry = canonicalTestQueueInput({
      threadId,
      userId: owner,
      kind: 'conversation_input',
      ownerAuthProvenance: 'strict',
      sourceId,
      content,
      targetCats: ['opus'],
      intent: 'execute',
    });
    const input = canonicalTestMessageInput({
      threadId,
      userId: owner,
      catId: null,
      from: entry.from,
      content,
      contentBlocks,
      mentions: ['opus'],
      timestamp: Date.now(),
      deliveryStatus: 'queued',
    });
    const admitted = await queue.send(messageStore, input, entry);
    assert.equal(admitted.outcome, 'enqueued');
    parentId = undefined;
    assert.equal((await processor.processNext(threadId, owner)).started, true);
    const deadline = Date.now() + 15_000;
    while ((!parentId || processor.hasProcessingSlotReservation(threadId, 'opus')) && Date.now() < deadline) {
      await delay(10);
    }
    assert.equal(
      processor.hasProcessingSlotReservation(threadId, 'opus'),
      false,
      sourceId + ' still owns the queue slot',
    );
    assert.deepEqual(await queue.listAllDurable(threadId), []);
    return messageStore
      .getByThread(threadId, 10, owner)
      .find(
        ({ lifecycle }) => lifecycle?.kind === 'response' && lifecycle.inputMessageIds.includes(admitted.message.id),
      );
  };

  return {
    send,
    parentStatus: () => invocationRecordStore.get(parentId)?.status,
    turns: deps.invocationDeps.turnExecutionStore,
  };
}
