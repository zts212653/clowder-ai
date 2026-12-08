import assert from 'node:assert/strict';
import test from 'node:test';
import '../../helpers/setup-cat-registry.js';
import { invokeSingleCat } from '../../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { HostTurnLifecycleHooks } from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { createLifecycleSourceAuthorization } from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-source-authorization.js';
import { getEventAuditLog } from '../../../dist/domains/cats/services/orchestration/EventAuditLog.js';
import { ContextEpochOwner } from '../../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import {
  InMemoryPresentationLedgerStore,
  PresentationLedger,
} from '../../../dist/domains/cats/services/session/context/PresentationLedger.js';
import { InMemoryContextEpochStore } from '../../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { LifecycleHookRegistry } from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

const scope = { ownerUserId: 'owner', threadId: 'thread', catId: 'cat', invocationId: 'invocation', sessionEpoch: 3 };
const presentationBudget = { maxChars: 12000, maxFragments: 1 };
const payload = {
  ...scope,
  triggerMessage: { id: 'source', text: 'Owner prompt', origin: 'human' },
  recentMessageRefs: [],
  presentationBudget,
};
const now = 100;
const observation = {
  generationId: `sha256:${'1'.repeat(64)}`,
  evidenceRef: 'provider-evidence',
  continuityDispositionRef: 'continuity-coordinate',
  occurredAt: now,
};

function offer(opaqueRef) {
  const subjectKey = `subject-${opaqueRef}`;
  const asOf = { kind: 'version', value: '1' };
  return {
    opaqueRef,
    validFrom: 90,
    expiresAt: 110,
    envelope: {
      candidate: { subjectKey, asOf, sourceTier: 'T0', requested: 'state', epistemicCeiling: 'mechanical_observation' },
      admission: {
        opportunityId: subjectKey,
        opportunityKind: 'write',
        producerOwner: 'producer',
        consumerScope: {
          kind: 'invocation',
          ownerUserId: scope.ownerUserId,
          threadId: scope.threadId,
          invocationId: scope.invocationId,
        },
        entryVersion: 'entry-1',
        subjectKey,
        asOf,
        sourceRefs: ['source'],
        eligibleSurfaces: ['dynamic_context'],
        presentationPolicyRef: 'policy',
        tokenBudget: 50,
        dedupeKey: subjectKey,
        expiresAt: 110,
        invalidators: [{ owner: 'producer', ref: 'source' }],
        epistemicCeiling: 'mechanical_observation',
      },
      segments: { state: 'Authoritative evidence observation' },
    },
  };
}

function declaration(id, providerPresentation, priority) {
  return {
    type: 'lifecycle-hook',
    id,
    hook: 'turn.init',
    method: id,
    priority,
    ...(providerPresentation ? { providerPresentation: true } : {}),
  };
}

test('settlement targets exactly the static contributing method and only its observed offered refs', async () => {
  const registry = new LifecycleHookRegistry();
  const calls = [];
  const lifecycle = new HostTurnLifecycleHooks(registry, async () => true);
  const activation = new AbortController();
  const sourceFacts = { nativeAnchor: 'granted-source' };
  registry.register(
    { pluginId: 'fixture-package', pluginInstanceId: 'fixture-instance' },
    [declaration('plain', false, 0), declaration('producer-a', true, 1), declaration('producer-b', true, 2)],
    async (instance, method, input, _signal, hook, permit) => {
      calls.push({ instance, method, input, hook, permit });
      if (input.phase === 'settle_presentation') return { settledRefs: input.deliveredRefs };
      if (method === 'plain') return { fragments: [{ id: 'ordinary', tier: 'hint', text: 'Existing fragment' }] };
      return {
        fragments: [],
        presentationPlan: {
          attemptRef: input.presentation.attemptRef,
          offers: [offer('shared-offer'), offer('not-delivered')],
          omitted: [{ opaqueRef: 'declined', validFrom: 90, expiresAt: 110 }],
        },
      };
    },
    activation.signal,
  );
  const prepared = await lifecycle.collectTurnInitWithPresentation(payload, {
    attemptRef: 'attempt-captured',
    sourceFacts,
    deadline: performance.now() + 600,
  });
  assert.equal(prepared.fragments[0].fragment.text, 'Existing fragment');
  assert.deepEqual(calls[0].input, payload);
  assert.equal(calls[0].permit, undefined);
  assert.deepEqual(
    prepared.presentations.map((entry) => entry.binding.contributionId),
    ['producer-a', 'producer-b'],
  );
  for (const call of calls.slice(1)) {
    assert.equal(call.input.presentation.attemptRef, 'attempt-captured');
    assert.equal(call.input.presentation.sourceFacts, undefined);
    assert.equal(call.permit.sourceFacts, sourceFacts);
  }
  const producerB = prepared.presentations[1];
  const receipt = { prepared: producerB, opaqueRef: 'shared-offer' };
  const confirmed = await lifecycle.settleProviderPresentations(
    [
      receipt,
      { prepared: producerB, opaqueRef: 'not-admitted' },
      { prepared: producerB, opaqueRef: 'declined' },
      { prepared: { ...prepared.presentations[0] }, opaqueRef: 'shared-offer' },
    ],
    observation,
  );
  assert.deepEqual(confirmed, [receipt]);
  const settlements = calls.filter(({ input }) => input.phase === 'settle_presentation');
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].method, 'producer-b');
  assert.equal(settlements[0].hook, 'turn.init');
  assert.deepEqual(settlements[0].input.deliveredRefs, ['shared-offer']);
  assert.equal(settlements[0].input.triggerMessage, undefined);
  assert.equal(settlements[0].input.evidenceRef, undefined);
  assert.deepEqual(settlements[0].permit.observation, observation);
  assert.deepEqual(await lifecycle.settleProviderPresentations([receipt], observation), []);
  activation.abort();
  assert.deepEqual(
    await lifecycle.settleProviderPresentations(
      [{ prepared: prepared.presentations[0], opaqueRef: 'shared-offer' }],
      observation,
    ),
    [],
  );
  assert.equal(calls.length, 4);
});

test('proof-only preparation preserves legacy isolation, respects the original deadline and fails closed', async () => {
  const registry = new LifecycleHookRegistry();
  const attempts = [];
  const lifecycle = new HostTurnLifecycleHooks(registry, async () => true);
  registry.register(
    { pluginId: 'fixture-package', pluginInstanceId: 'fixture-instance' },
    [declaration('plain', false, 0), declaration('producer', true, 1)],
    async (_instance, method, input, _signal, _hook, permit) => {
      attempts.push({ method, input, permit });
      if (input.attemptRef === 'short-attempt') {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (input.phase === 'settle_presentation') return { settledRefs: ['unissued-ref'] };
      return {
        fragments: [],
        presentationPlan: { attemptRef: input.attemptRef, offers: [offer('delivered')], omitted: [] },
      };
    },
    new AbortController().signal,
  );
  const preparation = {
    attemptRef: 'prepare-only',
    sourceFacts: { sourceRef: 'native-claim-coordinate' },
    deadline: performance.now() + 600,
  };
  const [plan] = await lifecycle.prepareProviderPresentations(scope, presentationBudget, preparation);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].method, 'producer');
  assert.equal(attempts[0].input.triggerMessage, undefined);
  assert.equal(attempts[0].input.sourceFacts, undefined);
  assert.equal(attempts[0].permit.sourceFacts, preparation.sourceFacts);
  assert.deepEqual(
    await lifecycle.settleProviderPresentations([{ prepared: plan, opaqueRef: 'delivered' }], observation),
    [],
  );
  assert.deepEqual(
    await lifecycle.prepareProviderPresentations(scope, presentationBudget, {
      ...preparation,
      attemptRef: 'short-attempt',
      deadline: performance.now() + 10,
    }),
    [],
  );
  assert.deepEqual(
    attempts.map(({ method }) => method),
    ['producer', 'producer', 'producer'],
  );
});

test('a wire phase alone cannot open proof-only lifecycle source authority', async () => {
  const signal = new AbortController().signal;
  let sourceReads = 0;
  const authorize = createLifecycleSourceAuthorization({
    ownerUserId: 'owner',
    threadStore: { get: () => ({ id: 'thread', createdBy: 'owner' }) },
    messageStore: {
      getById() {
        sourceReads++;
        return null;
      },
    },
    allowsTranscript: async () => true,
  });
  const producer = { pluginInstanceId: 'fixture-instance', providerPresentation: true };
  const prepare = { ...scope, phase: 'prepare_presentation', attemptRef: 'prepared', presentationBudget };
  const permit = { phase: 'prepare_presentation', attemptRef: 'prepared', sourceFacts: {} };
  assert.equal(await authorize(prepare, producer, signal), false);
  assert.equal(await authorize(prepare, producer, signal, { ...permit, attemptRef: 'other' }), false);
  assert.equal(await authorize(prepare, { ...producer, providerPresentation: false }, signal, permit), false);
  assert.equal(await authorize(prepare, producer, signal, permit), true);
  assert.equal(sourceReads, 0);
});
for (const observeExactInput of [true, false]) {
  test(`Codex transport waits for the actual submitted input ACK (${observeExactInput})`, async (t) => {
    t.mock.method(getEventAuditLog(), 'append', async (event) => ({
      ...event,
      id: 'fixture-audit',
      timestamp: Date.now(),
    }));
    const registry = new LifecycleHookRegistry();
    const seen = [];
    const settled = [];
    const holds = [];
    const notices = [];
    const lifecycle = new HostTurnLifecycleHooks(registry, async () => true);
    registry.register(
      { pluginId: 'fixture-package', pluginInstanceId: 'fixture-instance' },
      [declaration('producer', true, 0)],
      async (_instance, _method, input, _signal, _hook, permit) => {
        seen.push({ phase: input.phase, observation: permit?.observation });
        if (input.phase === 'settle_presentation') {
          assert.deepEqual(input.deliveredRefs, ['offer']);
          assert.match(permit.observation.evidenceRef, /fixture-native-ack$/);
          settled.push(input.phase);
          return { settledRefs: input.deliveredRefs };
        }
        assert.equal(input.phase, 'prepare_presentation');
        const entry = offer('offer');
        const validFrom = Date.now() - 50;
        const expiresAt = Date.now() + 10000;
        return {
          fragments: [],
          presentationPlan: {
            attemptRef: input.attemptRef,
            omitted: [],
            offers: [
              {
                ...entry,
                validFrom,
                expiresAt,
                envelope: {
                  ...entry.envelope,
                  admission: {
                    ...entry.envelope.admission,
                    expiresAt,
                    consumerScope: {
                      kind: 'invocation',
                      ownerUserId: input.ownerUserId,
                      threadId: input.threadId,
                      invocationId: input.invocationId,
                    },
                  },
                },
              },
            ],
          },
        };
      },
      new AbortController().signal,
    );
    const deps = {
      registry: {
        create: async () => ({ invocationId: 'ordinary-ack-test', callbackToken: 'fixture-token' }),
        verify: async () => ({ ok: false }),
      },
      apiUrl: 'file:///isolated-provider-fixture/',
      sessionManager: {
        get: async () => undefined,
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => process.cwd(),
      },
      threadStore: null,
      turnLifecycleHooks: lifecycle,
      contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
      presentationLedger: new PresentationLedger(new InMemoryPresentationLedgerStore()),
    };
    const service = {
      contextCapability: () => ({
        provider: 'openai',
        carrier: 'app_server',
        reportsRuntimeWindow: true,
        authoritativeUsage: true,
        usageTelemetry: 'available',
        nativeWindowControl: true,
        nativeCompressionControl: true,
        observesCompression: true,
        reason: 'fixture',
      }),
      async *invokeWithContinuityPreflight(preflight, options) {
        const { prompt: text } = await preflight.settle({
          evidence: { kind: 'started', runtimeSessionId: 'native-fixture' },
          compactions: [],
        });
        assert.match(text, /Authoritative evidence observation/);
        const request = await options.beforeProviderLaunch({
          v: 1,
          inputDeliveryEvidence: 'transport_ack',
          message: { body: text },
          nativeInstructions: [],
          runtime: { provider: 'openai', carrier: 'app_server' },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        await options.onProviderInputDelivered({ request, body: `${text} [different bytes]`, deliveryId: 'wrong' });
        assert.deepEqual(settled, []);
        yield { type: 'text', catId: 'codex', content: 'Ordinary first output', timestamp: Date.now() };
        assert.deepEqual(settled, [], 'provider output alone cannot replace the transport ACK');
        if (observeExactInput) {
          await options.onProviderInputDelivered({ request, body: text, deliveryId: 'fixture-native-ack' });
          await options.onProviderInputDelivered({ request, body: text, deliveryId: 'duplicate' });
        }
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };
    const messages = await Array.fromAsync(
      invokeSingleCat(deps, {
        userId: 'owner',
        threadId: 'thread',
        catId: 'codex',
        service,
        prompt: 'Ordinary prompt',
        ownerAuthProvenance: 'unknown',
        invocationOrigin: 'interactive',
        routeTopology: 'serial',
        isLastCat: true,
        lifecycleProviderPresentation: {
          sourceFacts: () => ({}),
          holdDelivery(receipts) {
            assert.deepEqual(
              receipts.map(({ opaqueRef }) => opaqueRef),
              ['offer'],
            );
            return { settle: (ok) => holds.push(ok), release() {} };
          },
          async onSettled(facts) {
            notices.push(facts);
            return [];
          },
        },
      }),
    );
    assert.ok(
      messages.some(({ content }) => content === 'Ordinary first output'),
      JSON.stringify(messages.filter(({ type }) => type === 'error')),
    );
    assert.deepEqual(
      settled,
      observeExactInput ? ['settle_presentation'] : [],
      JSON.stringify({ seen, holds, notices }),
    );
    assert.deepEqual(holds, observeExactInput ? [true] : []);
    assert.equal(notices.length, observeExactInput ? 1 : 0);
    if (observeExactInput)
      assert.deepEqual(
        notices[0].delivered.map(({ opaqueRef }) => opaqueRef),
        ['offer'],
      );
  });
}
