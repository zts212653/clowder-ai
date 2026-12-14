import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { isTurnProviderSettlePayload } from '@clowder-ai/plugin-contract/lifecycle-hooks';
import {
  HostTurnLifecycleHooks,
  observeLifecyclePrompt,
} from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { DeclaredRuntimeContributions } from '../../../dist/domains/plugin/declared/declared-runtime-contributions.js';
import {
  admitLifecycleHooks,
  LifecycleHookRegistry,
} from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { latestPromptHookDiagnostic } from '../../../dist/domains/plugin/declared/lifecycle/prompt-hook-diagnostics.js';

const turn = {
  invocationId: 'invocation-1',
  ownerUserId: 'owner',
  catId: 'cat',
  threadId: 'thread',
  sessionEpoch: 1,
  triggerMessage: { id: 'message-1', text: 'authorized input', origin: 'human' },
  recentMessageRefs: [],
  presentationBudget: { maxChars: 9, maxFragments: 3 },
};
const ended = {
  invocationId: turn.invocationId,
  ownerUserId: turn.ownerUserId,
  catId: turn.catId,
  threadId: turn.threadId,
  status: 'completed',
  userMessageRef: turn.triggerMessage.id,
  durationMs: 8,
};

const session = {
  ownerUserId: turn.ownerUserId,
  catId: turn.catId,
  threadId: turn.threadId,
  sessionEpoch: 1,
  scope: 'thread',
  existingFingerprints: {},
};

function declaration(id, options = {}) {
  return { type: 'lifecycle-hook', hook: 'turn.init', id, method: id, ...options };
}

function binding(registry, pluginId, declarations, invoke, authority) {
  const lifetime = new AbortController();
  const unregister = registry.register(
    { pluginId, pluginInstanceId: `${pluginId}:instance` },
    declarations,
    invoke,
    lifetime.signal,
    authority,
  );
  return {
    stop() {
      lifetime.abort();
      unregister();
    },
  };
}

function contribution(id, text) {
  return {
    fragments: [{ id, tier: 'hint', text }],
    receipts: [{ hookId: id, opaqueRef: `${id}-receipt` }],
  };
}

test('declared hooks require an invoker and an exposed action before registration', async () => {
  const registry = new LifecycleHookRegistry();
  const hook = declaration('prompt');
  await assert.rejects(admitLifecycleHooks('instance', [hook], registry), { code: 'UNSUPPORTED_TRANSPORT' });
  const invokeLifecycleHook = async () => undefined;
  await assert.rejects(
    admitLifecycleHooks('instance', [hook], registry, { invokeLifecycleHook, exposes: async () => false }),
    { code: 'PROTOCOL_VIOLATION' },
  );
  assert.equal(
    await admitLifecycleHooks('instance', [hook], registry, { invokeLifecycleHook, exposes: async () => true }),
    invokeLifecycleHook,
  );
  assert.deepEqual(registry.bindings('turn.init'), []);
});

test('collects authorized contributions in a stable order within one presentation budget', async () => {
  const registry = new LifecycleHookRegistry();
  const seen = [];
  for (const [pluginId, priority, offered] of [
    ['z', -1000, '6789'],
    ['a', 10, '123456'],
    ['denied', 1, 'private'],
    ['zz-last', 100, 'xyz'],
  ]) {
    binding(registry, pluginId, [declaration(pluginId, { priority })], async (_instanceId, method) => {
      seen.push(method);
      return contribution(method, offered);
    });
  }
  const hooks = new HostTurnLifecycleHooks(registry, (_payload, candidate) => candidate.pluginId !== 'denied');
  const result = await hooks.collectTurnInit(turn);
  assert.deepEqual(seen, ['a', 'z', 'zz-last']);
  assert.deepEqual(
    result.map(({ fragment }) => fragment.text),
    ['123456', 'xyz'],
  );
  assert.deepEqual(
    result.flatMap(({ receipts }) => receipts.map((receipt) => receipt.opaqueRef)),
    ['a-receipt', 'zz-last-receipt'],
  );
});

function openingFragment(id, text, options = {}) {
  return { id, section: 'identity_context', text, fingerprint: id, ...options };
}

test('only explicit identity-write permission from a verified catalog activation can add L0 text', async () => {
  const registry = new LifecycleHookRegistry();
  const runtime = new DeclaredRuntimeContributions({ packages: {}, configuration: {}, lifecycleHooks: registry });
  for (const [pluginId, kind, permission] of [
    ['trusted', 'catalog', { sessionIdentityWrite: true }],
    ['undeclared', 'catalog', {}],
    ['untrusted', 'local-directory', { sessionIdentityWrite: true }],
  ]) {
    const parsed = validateManifest({
      pluginId: `test.${pluginId}`,
      version: '0.1.0',
      contractVersion: '0.4.0-candidate.13',
      name: pluginId,
      runtime: { transport: 'builtin', entrypoint: 'index.js', dataDirectory: 'test' },
      features: [
        { id: 'opening', name: 'Opening', resources: [], contributions: [{ type: 'lifecycle-hook', id: 'opening' }] },
      ],
      contributions: [declaration('opening', { hook: 'session.init' })],
      ...permission,
    });
    assert.equal(parsed.valid, true, JSON.stringify(parsed.errors));
    await runtime.activate(
      {
        instance: { pluginInstanceId: pluginId },
        packageRecord: { pluginId, provenance: { kind }, manifest: parsed.manifest },
      },
      async () => undefined,
      {
        exposes: async () => true,
        invokeLifecycleHook: async () => ({ fragments: [openingFragment(pluginId, 'seed')] }),
      },
    );
  }
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const admission = await hooks.collectSessionInit(session);
  assert.deepEqual(
    admission.map(({ id }) => id),
    ['trusted'],
  );
  for (const binding of registry.bindings('session.init').filter(({ pluginId }) => pluginId !== 'trusted')) {
    assert.equal(latestPromptHookDiagnostic(binding, session.ownerUserId)?.reason, 'unauthorized_section');
    assert.equal(latestPromptHookDiagnostic(binding, 'another-owner'), undefined);
  }
  await runtime.deactivateAll();
});

test('drops whole L0 fragments above declared, host per-fragment, and aggregate budgets', async () => {
  const registry = new LifecycleHookRegistry();
  const warnings = [];
  const authority = { catalogVerified: true, sessionIdentityWrite: true };
  const first = [
    openingFragment('declared-limit', 'capsule', { maxChars: 3 }),
    openingFragment('host-limit', 'x'.repeat(2_001)),
    openingFragment('fits-first', 'y'.repeat(2_000)),
  ];
  const second = [openingFragment('fits-second', 'z'.repeat(2_000)), openingFragment('aggregate-limit', 'a')];
  for (const [pluginId, fragments] of [
    ['first', first],
    ['second', second],
  ]) {
    binding(
      registry,
      pluginId,
      [declaration(pluginId, { hook: 'session.init' })],
      async () => ({ fragments }),
      authority,
    );
  }
  const hooks = new HostTurnLifecycleHooks(registry, () => true, {
    warn: (diagnostic) => warnings.push(diagnostic),
    debug() {},
  });
  const admitted = await hooks.collectSessionInit(session);
  assert.deepEqual(
    admitted.map(({ id, text, complete }) => [id, text.length, complete]),
    [
      ['fits-first', 2_000, true],
      ['fits-second', 2_000, true],
    ],
  );
  assert.equal(admitted.every(Object.isFrozen), true);
  assert.deepEqual(
    warnings.map(({ pluginId, reason }) => [pluginId, reason]),
    [
      ['first', 'over_budget'],
      ['first', 'over_budget'],
      ['second', 'over_budget'],
    ],
  );
  assert.equal(
    warnings.some(({ text }) => text !== undefined),
    false,
  );
});

test('an ungranted catalog hook can only observe an exact complete canonical section for the owner', async () => {
  const registry = new LifecycleHookRegistry();
  const canonical = 'First paragraph.\n\nSecond paragraph.';
  const fragments = [openingFragment('exact', canonical), openingFragment('partial', 'First paragraph.')];
  binding(registry, 'catalog', [declaration('opening', { hook: 'session.init' })], async () => ({ fragments }), {
    catalogVerified: true,
    sessionIdentityWrite: false,
  });
  binding(registry, 'local', [declaration('opening', { hook: 'session.init' })], async () => ({ fragments }));
  const hooks = new HostTurnLifecycleHooks(
    registry,
    () => true,
    undefined,
    async () => [canonical],
  );
  const scoped = await hooks.collectNativeOpening(session);
  assert.equal(scoped.identitySections, undefined);
  assert.deepEqual(scoped.fragments, []);
  assert.deepEqual(await hooks.collectSessionInit({ ...session, scope: 'owner' }), []);
  const { fragments: observed } = await hooks.collectNativeOpening({ ...session, scope: 'owner' });
  assert.deepEqual(
    observed.map(({ id, observationOnly }) => [id, observationOnly]),
    [['exact', true]],
  );
});

test(
  'native owner identity lookup aborts a stalled reader and leaves the opening usable',
  { timeout: 2_000 },
  async () => {
    const warnings = [];
    let readSignal;
    const hooks = new HostTurnLifecycleHooks(
      new LifecycleHookRegistry(),
      () => true,
      { warn: (details) => warnings.push(details), debug() {} },
      async (_owner, _member, signal) => {
        readSignal = signal;
        return new Promise(() => {});
      },
    );
    const opening = await hooks.collectNativeOpening({ ...session, scope: 'owner' });
    assert.deepEqual(opening, { identitySections: [], fragments: [] });
    assert.equal(readSignal.aborted, true);
    assert.deepEqual(warnings, [{ catId: session.catId, threadId: session.threadId }]);
  },
);

test('malformed session output fails open with a content-free WARN and owner diagnosis', async () => {
  const registry = new LifecycleHookRegistry();
  binding(registry, 'bad-output', [declaration('opening', { hook: 'session.init' })], async () => ({
    fragments: 'secret',
  }));
  const [admittedBinding] = registry.bindings('session.init');
  const warnings = [];
  const hooks = new HostTurnLifecycleHooks(registry, () => true, {
    warn: (diagnostic) => warnings.push(diagnostic),
    debug() {},
  });
  assert.deepEqual(await hooks.collectSessionInit(session), []);
  assert.deepEqual(warnings, [
    {
      hook: 'session.init',
      pluginId: 'bad-output',
      contributionId: 'opening',
      threadId: session.threadId,
      catId: session.catId,
      sessionEpoch: 1,
      reason: 'invalid_result',
    },
  ]);
  assert.equal(latestPromptHookDiagnostic(admittedBinding, session.ownerUserId)?.reason, 'invalid_result');
});

test('deadline, failure and activation revocation fail open; late results are ignored', async () => {
  const registry = new LifecycleHookRegistry();
  binding(registry, 'time', [declaration('time', { timeoutMs: 5 })], async (_id, _method, _payload, signal) => {
    await delay(500, undefined, { signal });
    return contribution('time', 'late');
  });
  binding(registry, 'throws', [declaration('throws')], async () => {
    throw new Error('failure');
  });
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  const pending = binding(registry, 'pending', [declaration('pending')], async (_id, _method, _payload, signal) => {
    markStarted(signal);
    return finished;
  });
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const collected = hooks.collectTurnInit(turn);
  const callSignal = await started;
  pending.stop();
  assert.equal(callSignal.aborted, true);
  assert.deepEqual(await collected, []);
  finish(contribution('pending', 'late'));
  assert.deepEqual(await hooks.collectTurnInit(turn), []);
});

test('turn ended is detached and receives only delivered receipts for the original active instance', async () => {
  const registry = new LifecycleHookRegistry();
  const delivered = {};
  for (const pluginId of ['first', 'second']) {
    binding(
      registry,
      pluginId,
      [declaration(pluginId), declaration('ended', { hook: 'turn.ended' })],
      async (_id, method, payload) => {
        if (method !== 'ended') return contribution(method, 'show');
        if ('deliveredReceipts' in payload)
          delivered[pluginId] = payload.deliveredReceipts?.map(({ opaqueRef }) => opaqueRef) ?? [];
        await delay(5);
      },
    );
  }
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const entries = await hooks.collectTurnInit(turn);
  assert.equal(hooks.emitTurnEnded(ended, entries.slice(0, 1)), undefined);
  assert.deepEqual(delivered, {});
  await delay(10);
  assert.deepEqual(delivered, { first: ['first-receipt'], second: [] });
});

test('observed session fragments go only to the same live activation without exposing their native text', async () => {
  const registry = new LifecycleHookRegistry();
  const seen = new Map();
  const onEnded = (pluginId) =>
    binding(
      registry,
      pluginId,
      [declaration('opening', { hook: 'session.init' }), declaration('ended', { hook: 'turn.ended' })],
      async (_id, method, payload) => {
        if (method === 'ended') seen.set(pluginId, payload);
      },
    );
  onEnded('first');
  const stopped = onEnded('stopped');
  onEnded('foreign');
  onEnded('disabled');
  const [first, old, disabled] = ['first', 'stopped', 'disabled'].map((pluginId) =>
    registry.bindings('session.init').find((candidate) => candidate.pluginId === pluginId),
  );
  const receipt = { id: 'identity', fingerprint: 'revision-1', requestGenerationId: randomUUID(), observedAt: 123 };
  stopped.stop();
  onEnded('stopped');
  assert.equal(registry.setPromptContributionEnabled('disabled', 'opening', false), true);

  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  hooks.emitTurnEnded(
    ended,
    [],
    [
      { ...receipt, lifetime: first.lifetime, text: 'private native fixture' },
      { ...receipt, lifetime: old.lifetime },
      { ...receipt, lifetime: disabled.lifetime },
    ],
  );

  await delay(5);
  assert.deepEqual(seen.get('first').observedSessionFragments, [receipt]);
  assert.equal(seen.get('stopped').observedSessionFragments, undefined);
  assert.equal(seen.get('foreign').observedSessionFragments, undefined);
  assert.equal(seen.get('disabled').observedSessionFragments, undefined);
});

test('pre-send validation asks only for opted-in provider offer references on the declaring binding', async () => {
  const registry = new LifecycleHookRegistry();
  const validated = [];
  let sourceCurrent = true;
  const current = binding(
    registry,
    'offer-owner',
    [declaration('offers', { providerPresentation: true })],
    async (_instanceId, _method, payload) => {
      const check = payload.turnSignals?.lifecycleValidation;
      if (check) {
        validated.push(check.fragments);
        return { fragments: sourceCurrent ? [{ id: 'recheck', tier: 'context', text: 'still eligible' }] : [] };
      }
      const validFrom = Date.now();
      const expiresAt = validFrom + 10_000;
      const asOf = { kind: 'as_of', value: validFrom };
      const { ownerUserId, threadId, invocationId } = payload;
      return {
        fragments: [],
        presentationPlan: {
          attemptRef: payload.presentation.attemptRef,
          omitted: [],
          offers: ['recheck', 'ordinary'].map((opaqueRef) => ({
            opaqueRef,
            ...(opaqueRef === 'recheck' && { revalidate: true }),
            validFrom,
            expiresAt,
            envelope: {
              candidate: {
                subjectKey: opaqueRef,
                asOf,
                sourceTier: 'T2',
                requested: 'pointer',
                epistemicCeiling: 'pointer',
              },
              segments: { pointer: 'safe pointer' },
              admission: {
                opportunityId: opaqueRef,
                opportunityKind: 'recall',
                producerOwner: 'fixture.provider',
                consumerScope: { kind: 'invocation', ownerUserId, threadId, invocationId },
                entryVersion: 'fixture-v1',
                subjectKey: opaqueRef,
                asOf,
                sourceRefs: ['fixture-source'],
                eligibleSurfaces: ['dynamic_context', 'pointer'],
                presentationPolicyRef: 'fixture',
                tokenBudget: 30,
                expiresAt,
                dedupeKey: opaqueRef,
                invalidators: [{ owner: 'fixture.provider', ref: 'fixture-source' }],
                epistemicCeiling: 'pointer',
              },
            },
          })),
        },
      };
    },
  );
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const payload = { ...turn, presentationBudget: { maxChars: 100, maxFragments: 2 } };
  const offered = await hooks.collectTurnInit(payload);
  assert.deepEqual(
    offered.map(({ fragment }) => fragment.id),
    ['recheck', 'ordinary'],
  );
  assert.deepEqual(
    offered.flatMap(({ receipts }) => receipts),
    [],
  );
  assert.equal(await hooks.revalidateTurnInit(payload, offered.slice(1)), true);
  assert.deepEqual(validated, []);
  assert.equal(await hooks.revalidateTurnInit(payload, offered), true);
  const expected = [{ id: 'recheck', presentationKey: 'recheck', opaqueRefs: ['recheck'] }];
  assert.deepEqual(validated, [expected]);
  sourceCurrent = false;
  assert.equal(await hooks.revalidateTurnInit(payload, offered), false);
  assert.deepEqual(validated, [expected, expected]);
  current.stop();
  assert.equal(await hooks.revalidateTurnInit(payload, offered), false);
  assert.deepEqual(validated, [expected, expected]);
});

test('provider acceptance settles live references on their declaring lifecycle action', async () => {
  const registry = new LifecycleHookRegistry();
  const calls = [];
  const hook = declaration('opening', { providerPresentation: true });
  const plugin = binding(registry, 'first', [hook], async (_id, method, payload) => {
    calls.push({ method, payload });
    return { settledRefs: payload.deliveredRefs };
  });
  const [entry] = registry.bindings('turn.init');
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const { ownerUserId, threadId, catId, invocationId, sessionEpoch } = turn;
  const scope = { ownerUserId, threadId, catId, invocationId, sessionEpoch, attemptRef: 'attempt' };
  const now = Date.now();
  const fragments = [
    { binding: entry, provider: { scope, ref: 'delivered', expiresAt: now + 10_000 } },
    { binding: entry, provider: { scope, ref: 'expired', expiresAt: now - 1 } },
    { binding: entry },
  ];
  const requestGenerationId = randomUUID();
  const body = 'accepted provider input';
  const submission = { requestGenerationId, body, needsTransportAck: true, fragments };
  assert.equal(observeLifecyclePrompt(submission, requestGenerationId), null);
  assert.equal(observeLifecyclePrompt(submission, requestGenerationId, 'different prompt'), null);
  assert.equal(observeLifecyclePrompt(submission, randomUUID(), body), null);
  const { delivery: accepted } = observeLifecyclePrompt(submission, requestGenerationId, body);
  assert.equal(accepted.generationId, 'sha256:' + createHash('sha256').update(body).digest('hex'));
  await hooks.settleProviderDelivery(fragments, accepted);
  assert.deepEqual(calls, [
    {
      method: 'opening',
      payload: { ...scope, phase: 'settle_presentation', deliveredRefs: ['delivered'], delivery: accepted },
    },
  ]);
  assert.equal(isTurnProviderSettlePayload(calls[0].payload), true);
  plugin.stop();
  await hooks.settleProviderDelivery(fragments, accepted);
  assert.equal(calls.length, 1);
});

test('session dispatch warns and records bounded action and shared deadline failures', async (t) => {
  let now = 0;
  let abortedAt;
  const schedule = setTimeout;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback, ms) =>
    schedule(() => {
      // Simulate a timer firing just ahead of its monotonic deadline.
      now += ms === 300 ? 299.75 : ms;
      callback();
    }, 0),
  );
  const registry = new LifecycleHookRegistry();
  const seen = [];
  binding(
    registry,
    'first',
    [
      declaration('slow', { hook: 'session.init', timeoutMs: 10_000, priority: 1 }),
      declaration('again', { hook: 'session.init', priority: 2 }),
    ],
    async (_id, method, _payload, signal) => {
      seen.push(method);
      signal.addEventListener(
        'abort',
        () => {
          abortedAt = now;
        },
        { once: true },
      );
      await delay(5_000, undefined, { signal });
    },
  );
  binding(registry, 'second', [declaration('next', { hook: 'session.init' })], async (_id, method) => {
    seen.push(method);
    return { fragments: [] };
  });
  let sharedAbortedAt;
  binding(
    registry,
    'third',
    [declaration('shared', { hook: 'session.init' })],
    async (_id, method, _payload, signal) => {
      seen.push(method);
      signal.addEventListener(
        'abort',
        () => {
          sharedAbortedAt = now;
        },
        { once: true },
      );
      await delay(5_000, undefined, { signal });
    },
  );
  binding(registry, 'z-last', [declaration('skipped', { hook: 'session.init' })], async (_id, method) => {
    seen.push(method);
    return { fragments: [] };
  });
  const warnings = [];
  const hooks = new HostTurnLifecycleHooks(registry, () => true, {
    warn: (diagnostic) => warnings.push(diagnostic),
    debug() {},
  });
  assert.deepEqual(await hooks.collectSessionInit(session), []);
  assert.deepEqual(seen, ['slow', 'next', 'shared']);
  assert.equal(abortedAt, 300.75);
  assert.equal(sharedAbortedAt, 500.75);
  const expected = [
    ['slow', 'deadline'],
    ['again', 'dispatch_budget'],
    ['shared', 'deadline'],
    ['skipped', 'dispatch_budget'],
  ];
  assert.deepEqual(
    warnings.map(({ contributionId, reason }) => [contributionId, reason]),
    expected,
  );
  const outcomes = registry.bindings('session.init').flatMap((binding) => {
    const status = latestPromptHookDiagnostic(binding, session.ownerUserId);
    return status ? [[binding.contributionId, status.reason]] : [];
  });
  assert.deepEqual(outcomes, expected);
});

test('runtime contribution revocation aborts an admitted hook before runtime shutdown', async () => {
  const registry = new LifecycleHookRegistry();
  const runtime = new DeclaredRuntimeContributions({ packages: {}, configuration: {}, lifecycleHooks: registry });
  const start = (pluginId) =>
    runtime.activate(
      {
        instance: { pluginInstanceId: pluginId },
        packageRecord: { pluginId, manifest: { contributions: [declaration('collect')] } },
      },
      async () => undefined,
      {
        exposes: async () => true,
        invokeLifecycleHook: async (_id, _method, _payload, signal) => {
          callStarted.resolve(signal);
          return new Promise(() => {});
        },
      },
    );
  const callStarted = Promise.withResolvers();
  await start('first');
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const result = hooks.collectTurnInit(turn);
  const signal = await callStarted.promise;
  runtime.revokeLifecycleHooks('first');
  assert.equal(signal.aborted, true);
  assert.deepEqual(await result, []);
  assert.deepEqual(registry.bindings('turn.init'), []);
  await runtime.deactivate('first');
  await start('first');
  await start('second');
  runtime.revokeAllLifecycleHooks();
  assert.deepEqual(registry.bindings('turn.init'), []);
  await runtime.deactivateAll();
});
