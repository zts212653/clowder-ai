import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';
import { appendRecoveryFixture, recoveryProcessor } from '../helpers/append-recovery-fixture.js';

const ref = { pluginId: 'official.fixture', contributionId: 'fixture' };
const hostSessionId = 'host-session';
const invocationId = 'host-invocation';
const requiredOperations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];

test('a trusted native image is published once before its completed turn', async (t) => {
  const block = { kind: 'media_gallery', v: 1, id: 'image', items: [{ url: '/uploads/fixture.png' }] };
  const provider = createAgentAdapterSessionProvider(
    {
      invoke: async (action, _params, _signal, host) => {
        if (action === 'describe') return { title: 'Fixture' };
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'native' } };
        assert.equal(action, 'startTurn');
        host.recordNativeGeneratedImage(block);
        host.recordNativeGeneratedImage(block);
        return (async function* () {
          yield { type: 'done', outcome: 'completed' };
        })();
      },
      catId: 'cat-1',
    },
    t.signal,
  );
  const bridge = new AgentSessionBridgeService({
    catId: 'cat-1',
    provider,
    resolveHostSession: () => ({ sessionId: hostSessionId }),
  });
  const messages = await Array.fromAsync(bridge.invoke('draw', { invocationId }));
  assert.deepEqual(
    messages.map(({ type }) => type),
    ['system_info', 'done'],
  );
  assert.deepEqual(JSON.parse(messages[0].content), { type: 'rich_block', block });
});

test('unified native V2 session forwards negotiated input, receipts and pre-send continuity', async () => {
  const calls = [];
  const scope = new AbortController();
  const provider = createAgentAdapterSessionProvider(
    async (action, params) => {
      calls.push([action, params]);
      if (action === 'describe') {
        return { title: 'Fixture', input: { steer: true, readReceipt: true, completionReceipt: true, inspect: true } };
      }
      if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'native' } };
      if (action === 'input') return { status: 'accepted' };
      if (action === 'inspectInput') return 'accepted';
      if (action === 'inspectSessionContinuity')
        return {
          evidence: { kind: 'resumed', runtimeSessionId: 'native', requestedRuntimeSessionId: 'native' },
        };
      assert.equal(action, 'startTurn');
      return (async function* () {
        yield { type: 'input_read', deliveryId: 'delivery' };
        yield { type: 'input_completion', deliveryId: 'delivery', completed: true };
        yield { type: 'done', outcome: 'completed' };
      })();
    },
    scope.signal,
    { declaresInput: true, declaresInspectInput: true, continuityPreflight: true },
  );
  await provider.openSession({ sessionId: hostSessionId, cwd: process.cwd(), instructions: '' }, scope.signal);
  assert.deepEqual(provider.capabilities(hostSessionId), {
    input: 'supported',
    steer: 'supported',
    inputReadReceipt: 'supported',
    inputCompletionReceipt: 'supported',
    inspectInput: 'supported',
    cancelTurn: 'supported',
    compact: 'unsupported',
    observesCompaction: false,
    continuityEvidence: 'pre_send',
  });
  const started = await provider.startTurn(
    hostSessionId,
    {
      invocation: { invocationId, callbackEnv: {}, mcpServers: [] },
      prompt: {
        kind: 'deferred',
        requestedRuntimeSessionId: 'native',
        async settle({ evidence }) {
          assert.equal(evidence.kind, 'resumed');
          assert.equal(calls.at(-1)[0], 'inspectSessionContinuity');
          return { prompt: 'settled prompt', promptGenerationId: 'generation' };
        },
      },
    },
    scope.signal,
  );
  assert.equal(started.ok, true);
  assert.equal(calls.at(-1)[1].prompt, 'settled prompt');
  const message = { deliveryId: 'delivery', text: 'additional', messageIds: ['msg'], force: true };
  assert.deepEqual(await provider.input(hostSessionId, started.turn, message), { status: 'accepted' });
  assert.deepEqual(calls.at(-1)[1], { ...message, sessionId: hostSessionId, invocationId });
  assert.equal(await provider.inspectInput(hostSessionId, started.turn, 'delivery'), 'accepted');
  assert.deepEqual(
    (await Array.fromAsync(started.events)).map(({ type }) => type),
    ['input_read', 'input_completion', 'done'],
  );
});

async function startTurn({
  declareInput,
  capabilities,
  inputAvailable,
  signal,
  registeredInvocationId = invocationId,
}) {
  const declaration = {
    protocolVersion: 2,
    id: ref.contributionId,
    operations: [...requiredOperations, ...(declareInput ? ['input'] : [])],
  };
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'instance',
    packageDigest: 'fixture-digest',
    lifecycleRevision: 1,
    lifecycleState: 'installed',
    configReadiness: 'ready',
    activationState: 'enabled',
    runtimeState: 'healthy',
    installedAt: 1,
    updatedAt: 1,
  };
  const manifest = { pluginId: ref.pluginId, version: '1.0.0', contractVersion: '0.1.0', name: 'Input fixture' };
  const admission = {
    instance,
    packageRecord: {
      pluginId: manifest.pluginId,
      packageDigest: instance.packageDigest,
      version: manifest.version,
      contractVersion: manifest.contractVersion,
      manifest,
      signalSchemas: {},
      provenance: { kind: 'local-archive' },
      packageState: 'installed',
      verifiedAt: 1,
      updatedAt: 1,
    },
  };
  const activation = new AbortController();
  const finish = Promise.withResolvers();
  const calls = [];
  const registrations = [];
  let released = 0;
  const registry = new SessionImplementationRegistry();
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => declaration,
      operationActivationSignal: () => activation.signal,
      async invoke(_instance, action, params, context) {
        if (action === 'describe') return { title: 'Fixture', ...(capabilities ? { input: capabilities } : {}) };
        if (action === 'openSession')
          return {
            ok: true,
            binding: { state: 'bound', nativeSessionId: 'native-session' },
            ...(inputAvailable === undefined ? {} : { inputAvailable }),
          };
        if (action === 'startTurn') {
          return (async function* () {
            yield { type: 'output', text: 'working' };
            yield* await finish.promise;
            yield { type: 'done', outcome: 'completed' };
          })();
        }
        if (action === 'input') {
          calls.push({ params, nativeRuntime: context.nativeRuntime });
          if (params.text === 'conflicting') return { status: 'rejected', reason: 'invalid_input' };
          return { status: params.deliveryId === 'unknown-delivery' ? 'unknown' : 'accepted' };
        }
        if (action === 'cancel') return { ok: true };
        throw new Error(`Unexpected fixture action ${action}`);
      },
    },
    (_admission, _declaration, invokeModule) => invokeModule,
  );
  access.registerSession(admission, registry);
  const provider = registry.resolve(ref, { catId: 'cat-1' });
  const bridge = new AgentSessionBridgeService({
    catId: 'cat-1',
    provider,
    resolveHostSession: () => ({ sessionId: hostSessionId }),
  });
  const stream = bridge
    .invoke('hello', {
      invocationId,
      signal,
      activeRunDispatch: {
        invocationId: registeredInvocationId,
        register(dispatcher) {
          registrations.push(dispatcher);
          return () => released++;
        },
      },
    })
    [Symbol.asyncIterator]();
  assert.equal((await stream.next()).value?.type, 'text');
  return {
    calls,
    registrations,
    async close(events = []) {
      finish.resolve(events);
      const messages = await Array.fromAsync({ [Symbol.asyncIterator]: () => stream });
      assert.equal(messages.at(-1)?.type, 'done');
      return released;
    },
  };
}

for (const mode of ['read-completed', 'read-failed', 'unread-completed']) {
  test(`declared adapter completion receipts reach Queue and History (${mode})`, async () => {
    const run = await startTurn({ declareInput: true, capabilities: { readReceipt: true, completionReceipt: true } });
    const [dispatcher] = run.registrations;
    assert.equal(dispatcher.capabilities.inputCompletionReceipt, true);
    const queue = await appendRecoveryFixture((input, control) => dispatcher.dispatch(input, control), {
      invocationId,
      inputCompletionReceipt: true,
    });
    assert.equal((await queue.append()).outcome, 'appended');
    const sourceId = queue.admission.message.id;
    const pending = (await queue.messageStore.getById(sourceId)).lifecycle.dispatchRefs[0];
    assert.equal(pending.appendAcceptance, 'written');
    assert.equal(pending.inputRead.status, 'pending');
    assert.equal(pending.appendDelivery.requiresCompletion, true);
    const { deliveryId } = run.calls[0].params;
    const read = mode.startsWith('read-');
    const completed = mode === 'read-completed';
    assert.equal(
      await run.close([
        ...(read ? [{ type: 'input_read', deliveryId }] : []),
        { type: 'input_completion', deliveryId, completed },
      ]),
      1,
    );

    const source = await queue.messageStore.getById(sourceId);
    assert.equal(source.lifecycle.dispatchRefs[0].inputRead.status, read ? 'read' : 'pending');
    if (completed) assert.equal(source.lifecycle.dispatchRefs[0].appendAcceptance, 'accepted');
    else assert.equal(source.lifecycle.appendFailures[0].acceptance, 'incomplete');
    let replayed = 0;
    const restarted = recoveryProcessor({
      queue: queue.queue,
      messageStore: queue.messageStore,
      routeExecution: async function* () {
        replayed++;
        yield* [];
      },
    });
    await restarted.reconcileAppendDeliveries('thread');
    await restarted.requestDrain('thread');
    assert.equal(replayed, 0);
    assert.ok((await queue.messageStore.getById(queue.response.id)).lifecycle.inputMessageIds.includes(sourceId));
  });
}

test('V2 permits a declared optional input operation', () => {
  assert.equal(
    agentAdapterDeclaration.safeParse({
      protocolVersion: 2,
      id: ref.contributionId,
      operations: [...requiredOperations, 'input'],
    }).success,
    true,
  );
});

test('a V2 turn forwards append and opted-in force and treats the native receipt separately', async () => {
  const turn = await startTurn({ declareInput: true, capabilities: { steer: true, readReceipt: true } });
  const [dispatcher] = turn.registrations;
  assert.deepEqual(dispatcher?.capabilities, { append: true, steer: true, inputReadReceipt: true });
  let reads = 0;
  const input = {
    deliveryId: 'unknown-delivery',
    text: 'supplement',
    imagePaths: ['C:/workspace/fixture.png'],
    messageIds: ['message-1'],
    onInputRead: async () => {
      reads++;
    },
  };
  const options = { force: true, expectedInvocationId: invocationId };
  assert.deepEqual(await dispatcher.dispatch(input, { ...options, expectedInvocationId: 'older-turn' }), {
    accepted: false,
    reason: 'active_run_mismatch',
    acceptance: 'not_accepted',
  });
  assert.deepEqual(turn.calls, []);
  assert.equal(
    (await dispatcher.dispatch({ ...input, deliveryId: 'append-id' }, { ...options, force: false })).accepted,
    true,
  );
  assert.equal((await dispatcher.dispatch(input, options)).acceptance, 'unknown');
  assert.equal(reads, 0);
  assert.deepEqual(
    turn.calls.map(({ params, nativeRuntime }) => [params, nativeRuntime]),
    [
      [
        {
          sessionId: hostSessionId,
          invocationId,
          deliveryId: 'append-id',
          text: input.text,
          images: input.imagePaths,
          messageIds: input.messageIds,
        },
        undefined,
      ],
      [
        {
          sessionId: hostSessionId,
          invocationId,
          deliveryId: input.deliveryId,
          text: input.text,
          images: input.imagePaths,
          messageIds: input.messageIds,
          force: true,
        },
        undefined,
      ],
    ],
  );
  assert.equal(
    await turn.close([
      { type: 'input_read', deliveryId: 'different-delivery' },
      { type: 'input_read', deliveryId: input.deliveryId },
      { type: 'input_read', deliveryId: input.deliveryId },
    ]),
    1,
  );
  assert.equal(reads, 1);
  assert.equal((await dispatcher.dispatch(input, options)).reason, 'active_run_closed');
  assert.equal(turn.calls.length, 2);
});

test('V2 defaults preserve unsupported input and append-only adapters never receive forced input', async () => {
  const legacy = await startTurn({ declareInput: false });
  assert.deepEqual(legacy.registrations, []);
  await legacy.close();
  const undeclared = await startTurn({ declareInput: false, capabilities: { steer: true, readReceipt: true } });
  assert.deepEqual(undeclared.registrations, []);
  await undeclared.close();
  const mismatched = await startTurn({ declareInput: true, registeredInvocationId: 'previous-turn' });
  assert.deepEqual(mismatched.registrations, []);
  await mismatched.close();

  const turn = await startTurn({ declareInput: true });
  const [dispatcher] = turn.registrations;
  assert.deepEqual(dispatcher?.capabilities, { append: true, steer: false, inputReadReceipt: false });
  assert.deepEqual(
    await dispatcher.dispatch(
      { deliveryId: 'force-id', text: 'supplement', messageIds: [] },
      { force: true, expectedInvocationId: invocationId },
    ),
    { accepted: false, reason: 'provider_rejected', acceptance: 'not_accepted' },
  );
  assert.deepEqual(turn.calls, []);
  await turn.close();
});

test('declared input stays unavailable when the native open declines negotiation', async () => {
  const run = await startTurn({
    declareInput: true,
    capabilities: { readReceipt: true, completionReceipt: true },
    inputAvailable: false,
  });
  assert.deepEqual(run.registrations, []);
  assert.equal(await run.close(), 0);
  assert.deepEqual(run.calls, []);
});

test('Stop fences new input and drains exact read evidence to the first callback', async () => {
  const controller = new AbortController();
  const turn = await startTurn({
    declareInput: true,
    capabilities: { readReceipt: true },
    signal: controller.signal,
  });
  const [dispatcher] = turn.registrations;
  let firstReads = 0;
  let duplicateReads = 0;
  const options = { force: false, expectedInvocationId: invocationId };
  const delivery = {
    deliveryId: 'unknown-delivery',
    text: 'supplement',
    messageIds: ['message-1'],
    onInputRead: async () => {
      firstReads++;
    },
  };
  assert.equal((await dispatcher.dispatch(delivery, options)).acceptance, 'unknown');
  assert.equal(
    (
      await dispatcher.dispatch(
        {
          ...delivery,
          text: 'conflicting',
          onInputRead: async () => {
            duplicateReads++;
          },
        },
        options,
      )
    ).acceptance,
    'not_accepted',
  );
  controller.abort();
  assert.equal((await dispatcher.dispatch(delivery, options)).reason, 'active_run_closed');
  assert.equal(turn.calls.length, 2);
  assert.equal(await turn.close([{ type: 'input_read', deliveryId: delivery.deliveryId }]), 1);
  assert.deepEqual([firstReads, duplicateReads], [1, 0]);
});

test('a portable adapter checks forced-input support before returning a missing turn', async (t) => {
  const provider = createAgentAdapterSessionProvider(
    {
      catId: 'fixture',
      async invoke() {
        assert.fail('Input for an unopened session must never invoke the Worker');
      },
    },
    t.signal,
    { declaresInput: true },
  );
  const delivery = { deliveryId: 'delivery', text: 'hello', messageIds: [] };
  const turn = { invocationId: 'missing-turn' };
  assert.deepEqual(await provider.input('missing-session', turn, { ...delivery, force: true }), {
    status: 'unsupported',
  });
  assert.deepEqual(await provider.input('missing-session', turn, delivery), { status: 'turn_ended' });
});
