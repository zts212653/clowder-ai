import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { AcpProtocolError } from '../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { InvocationRecordStore } from '../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createAgentAdapterAcpRuntime } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-acp-runtime.js';
import { grantAgentAdapterDshDesktop } from '../dist/domains/plugin/declared/agent-adapter-native/dsh/agent-adapter-dsh-native-grant.js';
import { bundledAgentRegistry } from './helpers/bundled-agent-registry.js';
import { canonicalTestMessageInput, canonicalTestQueueInput } from './helpers/message-from-fixtures.js';
import { routingJourneyDeps } from './helpers/routing-journey-deps.js';

const pluginId = 'official.agent-dsh';
const contributionId = 'dsh';
const cwd = process.cwd();
const role = 'dsh-fixture';
const zipBlocks = [
  { type: 'file', fileName: 'changes.zip', mimeType: 'application/zip', url: '/uploads/changes.zip', fileSize: 22 },
];
const saved = Object.freeze({
  projectRoot: cwd,
  config: Object.freeze({
    command: 'dsh.cmd',
    startupArgs: ['--profile', 'acp', '--patch', 'fixture.yml'],
    transport: 'stdio',
  }),
  environment: Object.freeze({ DSH_HOME: cwd }),
});

function fixture(
  t,
  { closeFails = false, useSavedRole = true, nativeSessions = [], catId = role, answer, localArchive = false } = {},
) {
  const activation = new AbortController();
  t.after(() => activation.abort());
  const calls = [];
  const seen = [];
  const workerResumes = [];
  const workerTurns = [];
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
            if (event.kind === 'terminal') yield { type: 'done', outcome: 'completed' };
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
          prompt: acp.prompt,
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

test('a ZIP rejected by the DSH Host settles the original response and releases its queue slot', async (t) => {
  await import('./helpers/setup-cat-registry.js');
  const answer = 'DSH accepted the next text turn';
  const f = fixture(t, { catId: 'opus', nativeSessions: ['original'], answer });
  t.after(() => f.service.releaseAll('fixture-ended'));
  const provider = {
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
  await Array.fromAsync(provider.invoke('warm the existing session', { invocationId: 'warm' }));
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
  const threadId = 'dsh-zip-thread';
  const owner = 'dsh-zip-owner';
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
    const deadline = Date.now() + 3000;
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
  const reply = await send('zip-only', '', zipBlocks);
  assert.equal(reply?.lifecycle?.status, 'failed');
  assert.match(reply.content, /仅支持文本/);
  assert.equal(invocationRecordStore.get(parentId)?.status, 'failed');
  assert.deepEqual(f.workerTurns, ['warm']);
  assert.deepEqual(f.calls, [
    ['resume', 'original'],
    ['prompt', 'original', 'warm the existing session'],
  ]);

  const next = await send('next-text', 'continue after the unsupported ZIP');
  assert.equal(next?.lifecycle?.status, 'completed');
  assert.equal(next.content, answer);
  assert.equal(invocationRecordStore.get(parentId)?.status, 'succeeded');
  assert.deepEqual(f.workerTurns, ['warm', 'journey-2']);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2].slice(0, 2), ['prompt', 'original']);

  const cold = await Array.fromAsync(
    f.service.invoke('reject before opening a second host session', {
      ...f.options,
      hostSessionId: 'separate-cold-host',
      invocationId: 'cold-zip',
      sessionId: 'original',
      contentBlocks: zipBlocks,
    }),
  );
  assert.deepEqual(
    cold.map(({ type, providerTeardown }) => [type, providerTeardown]),
    [
      ['error', undefined],
      ['done', undefined],
    ],
  );
  assert.match(cold[0].error, /仅支持文本/);
  assert.deepEqual(f.workerResumes, [{ nativeSessionId: 'original', onUnavailable: 'fail' }]);
  assert.equal(f.calls.length, 3);
});

for (const closeFails of [false, true]) {
  test(`approved saved DSH does not replace a missing ID when shutdown ${closeFails ? 'times out' : 'succeeds'}`, async (t) => {
    const f = fixture(t, { closeFails });
    const events = await Array.fromAsync(
      f.service.invoke('must not prompt a replacement', { ...f.options, sessionId: 'original' }),
    );
    assert.deepEqual(f.calls, [['resume', 'original'], ['close']]);
    assert.deepEqual(
      events.map(({ type, errorCode }) => [type, errorCode]),
      [
        ['error', 'resume_unavailable'],
        ['done', 'resume_unavailable'],
      ],
    );
    assert.ok(events.every(({ metadata }) => !metadata?.sessionId));
    assert.deepEqual(f.seen, [{ nativeId: 'original', policy: 'fail', saved }]);
    assert.deepEqual(f.workerResumes, [{ nativeSessionId: 'original', onUnavailable: 'fail' }]);
  });
}

test('a DSH local archive cannot register the reserved official provider', (t) => {
  const f = fixture(t, { localArchive: true });
  assert.equal(f.provider, undefined);
  assert.deepEqual(f.calls, []);
});

test('fresh and absent saved-launch cases retain existing ACP open policy', async (t) => {
  for (const [config, resume] of [
    [{}, false],
    [{ useSavedRole: false }, true],
  ]) {
    const f = fixture(t, config);
    assert.deepEqual(
      await f.provider.openSession(
        {
          sessionId: 'fixture-host',
          cwd,
          instructions: 'fixture',
          hostOptions: f.options,
          ...(resume ? { resume: { nativeSessionId: 'original', onUnavailable: 'start_new' } } : {}),
        },
        new AbortController().signal,
      ),
      {
        ok: true,
        binding: { state: 'bound', nativeSessionId: 'replacement' },
        ...(resume ? { resumeFallback: { previousSessionId: 'original', reason: 'unavailable' } } : {}),
      },
    );
    assert.deepEqual(f.calls, resume ? [['resume', 'original'], ['close'], ['new']] : [['new']]);
    assert.equal(f.seen[0].policy, resume ? 'start_new' : undefined);
  }
});

for (const replacementExists of [false, true]) {
  test(`approved saved DSH follows a changed binding to a ${replacementExists ? 'valid' : 'missing'} ID`, async (t) => {
    const f = fixture(t, { nativeSessions: replacementExists ? ['original', 'other'] : ['original'] });
    t.after(() => f.service.releaseAll('fixture-ended'));
    for (const prompt of ['first', 'warm']) {
      const events = await Array.fromAsync(
        f.service.invoke(prompt, { ...f.options, sessionId: 'original', invocationId: prompt }),
      );
      assert.deepEqual(
        events.map(({ type, errorCode, metadata }) => [type, errorCode, metadata.sessionId]),
        [['done', undefined, 'original']],
      );
    }
    assert.deepEqual(f.calls, [
      ['resume', 'original'],
      ['prompt', 'original', 'first'],
      ['prompt', 'original', 'warm'],
    ]);

    const events = await Array.fromAsync(
      f.service.invoke('after rebind', {
        ...f.options,
        sessionId: 'other',
        invocationId: 'rebound',
        ...(replacementExists ? { systemPrompt: 'instructions changed too' } : {}),
      }),
    );
    assert.deepEqual(
      events.map(({ type, errorCode, metadata }) => [type, errorCode, metadata.sessionId]),
      replacementExists
        ? [['done', undefined, 'other']]
        : [
            ['error', 'resume_unavailable', undefined],
            ['done', 'resume_unavailable', undefined],
          ],
    );
    assert.deepEqual(f.calls.slice(3), [
      ['close'],
      ['resume', 'other'],
      ...(replacementExists ? [['prompt', 'other', 'after rebind']] : [['close']]),
    ]);
    assert.deepEqual(f.workerResumes, [
      { nativeSessionId: 'original', onUnavailable: 'fail' },
      { nativeSessionId: 'other', onUnavailable: 'fail' },
    ]);
  });
}
