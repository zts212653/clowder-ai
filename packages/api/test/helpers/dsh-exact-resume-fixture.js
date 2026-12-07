import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { InvocationQueue } from '../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationTracker } from '../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import {
  AcpProtocolError,
  AcpStreamIdleError,
} from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { routeSerial } from '../../dist/domains/cats/services/agents/routing/route-serial.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { InvocationRecordStore } from '../../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createAgentAdapterAcpRuntime } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-acp-runtime.js';
import { grantAgentAdapterDshDesktop } from '../../dist/domains/plugin/declared/agent-adapter-native/dsh/agent-adapter-dsh-native-grant.js';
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
  let reportIdle;
  let retired = false;
  const acp = createAgentAdapterAcpRuntime(
    async () => ({
      cwd,
      client: {
        async resumeSession(id) {
          calls.push(['resume', id]);
          if (nativeSessions.includes(id)) return { sessionId: id };
          throw new AcpProtocolError(-32602, 'No such native session');
        },
        async newSession() {
          calls.push(['new']);
          return { sessionId: 'replacement' };
        },
        isSafeForSingleFlightReuse: true,
        hasPromptFinalResponse: () => true,
        async *promptStream(id, prompt) {
          calls.push(['prompt', id, prompt]);
          if (idleFailure && prompt.includes('fixture idle')) throw new AcpStreamIdleError(id, 90_018, 0, 90_000);
          if (answer) yield { sessionId: id, update: { content: { type: 'text', text: answer } } };
          return 'end_turn';
        },
        async close() {
          calls.push(['close']);
          if (closeFails) throw new Error('ACP process did not exit after forced shutdown');
        },
        async closeSession() {},
      },
    }),
    activation.signal,
    undefined,
    idleFailure
      ? (_id, error) => {
          retired = true;
          reportIdle({ code: 'stream_idle_stall', message: error.message });
        }
      : undefined,
  );
  const ref = { pluginId, contributionId };
  const registry = bundledAgentRegistry({
    ref,
    pluginInstanceId: 'dsh-instance',
    packageRoot: cwd,
    lifetime: activation.signal,
    localArchive,
    async invoke(_instanceId, action, input, context) {
      if (action === 'describe') {
        return {
          title: 'DeepSeek Harness',
          input: { readReceipt: true, completionReceipt: true, inspect: true },
        };
      }
      if (action === 'release') {
        await context.nativeRuntime.acp.release(input.sessionId);
        return { ok: true };
      }
      if (action === 'startTurn') {
        workerTurns.push(input.invocationId);
        return (async function* () {
          const acp = context.nativeRuntime?.acp;
          if (!acp) throw new Error('DeepSeek Harness session unavailable');
          const events = await acp.prompt({ hostSessionId: input.sessionId, prompt: input.prompt }, context.signal);
          for await (const event of events) {
            if (event.kind === 'terminal')
              yield {
                type: 'done',
                outcome: event.finalResponse && event.stopReason === 'end_turn' ? 'completed' : 'failed',
              };
            else yield { type: 'output', text: event.update.update.content.text };
          }
        })();
      }
      assert.equal(action, 'openSession');
      workerResumes.push(input.resume);
      if (!context.nativeRuntime?.acp) return { ok: false, code: 'failed' };
      const result = await context.nativeRuntime.acp.open(
        { hostSessionId: input.sessionId, resumeNativeSessionId: input.resume?.nativeSessionId },
        context.signal,
      );
      return result.ok
        ? { ok: true, binding: { state: 'bound', nativeSessionId: result.nativeSessionId } }
        : { ...result, reason: 'DeepSeek Harness could not open the native session' };
    },
    grant(request) {
      if (request.action === 'describe') {
        assert.equal(request.hostSession, undefined);
        return;
      }
      const { hostSession } = request;
      if (hostSession.hostOptions?.contentBlocks?.length) return grantAgentAdapterDshDesktop(request);
      return {
        acp: {
          open(input, signal) {
            seen.push({
              nativeId: input.resumeNativeSessionId,
              policy: hostSession.resumePolicy,
              saved: hostSession.hostOptions?.registeredAcpLaunch,
            });
            return acp.open(input, signal, hostSession.resumePolicy === 'fail');
          },
          async prompt(input, signal) {
            reportIdle = hostSession.recordNativeExitDetail;
            if (retired) {
              const reopened = await acp.open(
                { hostSessionId: input.hostSessionId, resumeNativeSessionId: hostSession.nativeSessionId },
                signal,
                true,
              );
              assert.equal(reopened.nativeSessionId, hostSession.nativeSessionId);
              retired = false;
            }
            return acp.prompt(input, signal);
          },
          release: acp.release,
        },
      };
    },
  });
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
