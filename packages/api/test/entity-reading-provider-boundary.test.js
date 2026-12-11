import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { authorizeConversationLifecycle } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-trigger.js';
import { routeParallel } from '../dist/domains/cats/services/agents/routing/route-parallel.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import {
  InMemoryPresentationLedgerStore,
  PresentationLedger,
} from '../dist/domains/cats/services/session/context/PresentationLedger.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

const fragment = 'A currently authorized plugin pointer';

test('second owner gets exact ordinary turn authority without installation-only opening authority', async () => {
  const threadStore = new ThreadStore();
  const thread = threadStore.create('second-owner', 'Owned thread');
  const message = {
    id: 'ordinary',
    threadId: thread.id,
    userId: thread.createdBy,
    from: { kind: 'user', userId: thread.createdBy },
    catId: null,
    content: 'Human input',
  };
  const whisper = { ...message, id: 'revealed', visibility: 'whisper', whisperTo: ['opus'], revealedAt: 100 };
  const messages = new Map([
    [message.id, message],
    [whisper.id, whisper],
  ]);
  const authorize = authorizeConversationLifecycle(
    {
      threadStore,
      messageStore: { getById: (id) => messages.get(id) },
    },
    'installation-owner',
  );
  const owner = { ownerUserId: thread.createdBy, catId: 'opus', threadId: thread.id };
  assert.equal(await authorize(owner, { hook: 'session.init' }), false);
  const turn = { ...owner, triggerMessage: { id: message.id, origin: 'human' } };
  assert.equal(await authorize(turn, { hook: 'turn.init' }), true);
  assert.equal(await authorize({ ...turn, ownerUserId: 'other' }, { hook: 'turn.init' }), false);
  assert.equal(
    await authorize({ ...turn, triggerMessage: { id: whisper.id, origin: 'human' } }, { hook: 'turn.init' }),
    false,
  );
  assert.equal(
    await authorize({ ...turn, triggerMessage: { id: message.id, origin: 'system' } }, { hook: 'turn.init' }),
    false,
  );
  assert.equal(await authorize({ ...owner, userMessageRef: message.id }, { hook: 'turn.ended' }), true);
});

function fixture(t, beforeValidation) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const attempted = [];
  const accepted = [];
  const events = [];
  const settled = [];
  const registry = new LifecycleHookRegistry();
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let validationCalls = 0;
  registry.register(
    { pluginId: 'fixture', pluginInstanceId: 'fixture-instance' },
    [{ type: 'lifecycle-hook', id: 'offer', hook: 'turn.init', method: 'offer', providerPresentation: true }],
    async (_id, _method, payload) => {
      if (payload.phase === 'settle_presentation') {
        settled.push(...payload.deliveredRefs);
        return { settledRefs: payload.deliveredRefs };
      }
      const validation = payload.turnSignals?.lifecycleValidation;
      if (validation) {
        await beforeValidation?.();
        validationCalls++;
        const [{ id, presentationKey, opaqueRefs }] = validation.fragments;
        assert.deepEqual([id, presentationKey, ...opaqueRefs], ['pointer', 'pointer', 'pointer']);
        return { fragments: beforeValidation ? [] : [{ id: 'pointer', text: '', tier: 'context' }] };
      }
      const { ownerUserId, threadId, invocationId, presentation } = payload;
      const scope = { kind: 'invocation', ownerUserId, threadId, invocationId };
      const asOf = { kind: 'version', value: 'current' };
      const expiresAt = Date.now() + 60_000;
      return {
        fragments: [],
        presentationPlan: {
          attemptRef: presentation.attemptRef,
          offers: [
            {
              opaqueRef: 'pointer',
              validFrom: Date.now(),
              expiresAt,
              revalidate: true,
              envelope: {
                candidate: {
                  subjectKey: 'pointer',
                  asOf,
                  sourceTier: 'T2',
                  requested: 'pointer',
                  epistemicCeiling: 'pointer',
                },
                segments: { pointer: fragment },
                admission: {
                  opportunityId: 'pointer',
                  opportunityKind: 'recall',
                  producerOwner: 'fixture',
                  consumerScope: scope,
                  entryVersion: '1',
                  subjectKey: 'pointer',
                  asOf,
                  sourceRefs: ['fixture-source'],
                  eligibleSurfaces: ['dynamic_context'],
                  presentationPolicyRef: 'fixture-recall',
                  tokenBudget: 40,
                  dedupeKey: 'pointer',
                  expiresAt,
                  invalidators: [{ owner: 'fixture', ref: 'source_corrected' }],
                  epistemicCeiling: 'pointer',
                },
              },
            },
          ],
          omitted: [],
        },
      };
    },
    lifetime.signal,
  );
  let sequence = 0;
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'Entity reading');
  const messages = new Map([
    [
      'current-message',
      {
        id: 'current-message',
        userId: 'owner',
        from: { kind: 'user', userId: 'owner' },
        threadId: thread.id,
        catId: null,
        content: 'read this',
        mentions: [],
        timestamp: Date.now(),
      },
    ],
  ]);
  const deps = {
    services: {},
    invocationDeps: {
      registry: {
        create: async () => ({ invocationId: `inv-${++sequence}`, callbackToken: `tok-${sequence}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp',
      },
      threadStore,
      apiUrl: 'http://127.0.0.1:3102',
      contextEpochOwner: {
        async resolve({ disposition }) {
          return {
            scopeKey: 'owner::opus::reading-thread',
            contextEpoch: 7,
            contextMode: 'cold',
            lastTransitionRef: 'fixture:epoch',
            consumedCompactionEventIds: [],
            transition: 'fresh',
            normalizedDisposition: disposition,
            healthSignals: [],
          };
        },
      },
      presentationLedger: new PresentationLedger(new InMemoryPresentationLedgerStore()),
    },
    messageStore: {
      append: async (message) => {
        const row = { id: `message-${++sequence}`, mentions: [], timestamp: Date.now(), ...message };
        messages.set(row.id, row);
        return row;
      },
      getById: async (id) => messages.get(id) ?? null,
      getRecent: async () => [],
      getMentionsFor: async () => [],
      getRecentMentionsFor: async () => [],
      getBefore: async () => [],
      getByThread: async () => [],
      getByThreadAfter: async () => [],
      getByThreadBefore: async () => [],
    },
    draftStore: { delete: async () => {}, touch: async () => {}, upsert: async () => {} },
    socketManager: { broadcastToRoom() {} },
    evidenceStore: { getDb: () => db },
  };
  deps.invocationDeps.messageStore = deps.messageStore;
  deps.invocationDeps.turnLifecycleHooks = new HostTurnLifecycleHooks(
    registry,
    authorizeConversationLifecycle({ threadStore, messageStore: deps.messageStore }, 'installation-owner'),
  );
  return {
    accepted,
    attempted,
    events,
    settled,
    validationCalls: () => validationCalls,
    async run(strategy, beforeBoundary = (prompt) => prompt) {
      deps.services.opus = {
        contextCapability: () => ({
          provider: 'openai',
          carrier: 'exec_json',
          reportsRuntimeWindow: true,
          authoritativeUsage: true,
          usageTelemetry: 'available',
          nativeWindowControl: true,
          nativeCompressionControl: true,
          observesCompression: true,
          reason: 'fixture',
        }),
        async *invoke(prompt, options) {
          attempted.push(prompt);
          const body = beforeBoundary(prompt, attempted.length);
          await options.beforeProviderLaunch({
            v: 1,
            message: { body },
            nativeInstructions: [],
            runtime: {},
            tools: { finalSurface: 'unknown' },
            providerNativeVisibility: 'unknown',
          });
          accepted.push(body);
          yield { type: 'text', catId: 'opus', content: 'main reply continues', timestamp: Date.now() };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        },
      };
      for await (const event of strategy(deps, ['opus'], 'read this', 'owner', thread.id, {
        currentUserMessageId: 'current-message',
        ownerAuthProvenance: 'strict',
      }))
        events.push(event);
    },
  };
}

for (const [name, strategy] of [
  ['serial', routeSerial],
  ['parallel', routeParallel],
]) {
  test(name + ' withdraws a pointer revoked at provider preparation and preserves the main reply', async (t) => {
    const f = fixture(t, () => new Promise((resolve) => setImmediate(resolve)));
    await f.run(strategy);
    assert.equal(f.validationCalls(), 1);
    assert.equal(f.attempted.length, 2);
    assert.ok(f.attempted[0].includes(fragment));
    assert.equal(f.accepted.length, 1);
    assert.ok(!f.accepted[0].includes(fragment));
    assert.ok(f.events.some((event) => event.content === 'main reply continues'));
    assert.deepEqual(
      f.events.filter((event) => event.type === 'error'),
      [],
    );
    assert.deepEqual(f.settled, []);
  });

  test(name + ' never settles a pointer missing from the prepared provider request', async (t) => {
    const f = fixture(t);
    await f.run(strategy, (prompt) => prompt.replace(fragment, ''));
    assert.ok(f.attempted[0].includes(fragment));
    assert.deepEqual(f.accepted, []);
    assert.deepEqual(f.settled, []);
  });
}
