// Exercise the real provider delivery boundary with two independently registered
// test hooks sharing Redis. The test hook owns its delivery records.
import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import Redis from 'ioredis';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { authorizeConversationLifecycle } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-trigger.js';
import { promptGenerationId } from '../dist/domains/cats/services/agents/invocation/provider-presentation-delivery.js';
import {
  ContextEpochOwner,
  contextEpochScopeKey,
} from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { RedisContextEpochStore } from '../dist/domains/cats/services/stores/redis/RedisContextEpochStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { assertRedisIsolationOrThrow, redisIsolationSkipReason } from './helpers/redis-test-helpers.js';

const REDIS_URL = process.env.REDIS_URL;
const TEST_PREFIX = 'test:f296-b3b2-route:' + randomUUID() + ':';
const provider = { provider: 'openai', carrier: 'exec_json' };
const capability = {
  ...provider,
  reportsRuntimeWindow: true,
  authoritativeUsage: true,
  usageTelemetry: 'available',
  nativeWindowControl: true,
  nativeCompressionControl: true,
  observesCompression: true,
  reason: 'fixture',
};

function instance(redis, stores, scope, trigger, deliveries) {
  const contextEpochOwner = new ContextEpochOwner(new RedisContextEpochStore(redis));
  const registry = new LifecycleHookRegistry();
  registry.register(
    { pluginId: 'fixture.lifecycle', pluginInstanceId: 'fixture.lifecycle:' + randomUUID() },
    [{ type: 'lifecycle-hook', hook: 'turn.init', id: 'opening', method: 'fixture.open', providerPresentation: true }],
    async (_id, _method, payload) => {
      const { ownerUserId, threadId, invocationId, sessionEpoch } = payload;
      const ref = 'cue-shared-redis';
      const key = 'fixture-presentation:' + sessionEpoch;
      assert.equal(ownerUserId, scope.userId);
      assert.equal(threadId, scope.threadId);
      if (payload.phase === 'settle_presentation') {
        assert.deepEqual(payload.deliveredRefs, [ref]);
        const { generationId, occurredAt } = payload.delivery;
        assert.equal(await redis.set(key, JSON.stringify({ generationId, occurredAt }), 'NX'), 'OK');
        deliveries.push({ generationId, invocationId, sessionEpoch });
        return { settledRefs: payload.deliveredRefs };
      }

      assert.deepEqual(payload.triggerMessage, { id: trigger.id, text: trigger.content, origin: 'human' });
      const { attemptRef } = payload.presentation;
      if (await redis.exists(key)) return { fragments: [], presentationPlan: { attemptRef, offers: [], omitted: [] } };
      const validFrom = Date.now();
      const expiresAt = validFrom + 30_000;
      const subjectKey = 'fixture:feature:F296';
      const asOf = { kind: 'version', value: 'fixture-revision' };
      return {
        fragments: [],
        presentationPlan: {
          attemptRef,
          omitted: [],
          offers: [
            {
              opaqueRef: ref,
              validFrom,
              expiresAt,
              envelope: {
                candidate: { subjectKey, asOf, sourceTier: 'T2', requested: 'pointer', epistemicCeiling: 'pointer' },
                segments: {
                  pointer: '<recall-opportunity-pointer v="1">Drill: graph fixture-handle</recall-opportunity-pointer>',
                  state: 'legacy candidate title and summary',
                },
                admission: {
                  opportunityId: 'fixture-opportunity',
                  opportunityKind: 'recall',
                  producerOwner: 'fixture.lifecycle',
                  consumerScope: { kind: 'invocation', ownerUserId, threadId, invocationId },
                  entryVersion: 'fixture-v1',
                  subjectKey,
                  asOf,
                  sourceRefs: [trigger.id],
                  eligibleSurfaces: ['dynamic_context', 'pointer'],
                  presentationPolicyRef: 'fixture',
                  tokenBudget: 300,
                  dedupeKey: subjectKey,
                  expiresAt,
                  invalidators: [{ owner: 'fixture.lifecycle', ref: trigger.id }],
                  epistemicCeiling: 'pointer',
                },
              },
            },
          ],
        },
      };
    },
    new AbortController().signal,
  );
  return {
    contextEpochOwner,
    hooks: new HostTurnLifecycleHooks(registry, authorizeConversationLifecycle(stores, scope.userId)),
  };
}

async function invoke(instance, invocationId, stores, scope, trigger, prompts, deliveries) {
  const beforeCount = deliveries.length;
  const service = {
    contextCapability: () => capability,
    async *invoke(prompt, options) {
      await options.beforeProviderLaunch({
        v: 1,
        message: { body: prompt },
        nativeInstructions: [],
        runtime: provider,
        tools: { finalSurface: 'unknown' },
        providerNativeVisibility: 'unsupported',
      });
      assert.equal(deliveries.length, beforeCount, 'prepare and launch must leave the delivery record untouched');
      prompts.push(prompt);
      yield { type: 'text', catId: scope.catId, content: 'delivered', timestamp: Date.now() };
      yield { type: 'done', catId: scope.catId, timestamp: Date.now() };
    },
  };
  for await (const message of invokeSingleCat(
    {
      ...stores,
      registry: { create: async () => ({ invocationId, callbackToken: 'fixture-' + invocationId }) },
      sessionManager: {
        get: async () => undefined,
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => process.cwd(),
      },
      apiUrl: 'http://127.0.0.1:3004',
      turnLifecycleHooks: instance.hooks,
      contextEpochOwner: {
        resolve: (input) =>
          instance.contextEpochOwner.resolve({
            ...input,
            disposition: {
              state: 'resumed',
              reason: 'resume_confirmed',
              evidenceRef: 'provider:resume',
              runtimeSessionId: 'native-f296',
            },
          }),
      },
    },
    {
      ...scope,
      service,
      prompt: 'base prompt',
      ownerAuthProvenance: 'strict',
      executionCausal: { triggerMessageId: trigger.id },
      rebuildPromptAfterSessionSeal: async () => 'cold rebuild',
      invocationOrigin: 'interactive',
      routeTopology: 'serial',
      isLastCat: true,
    },
  )) {
    assert.notEqual(message.type, 'error', String(message.error));
  }
}

describe(
  'F296 B3b-2 durable declared projection delivery at the provider surface',
  { skip: redisIsolationSkipReason(REDIS_URL) },
  () => {
    let redis;

    before(async () => {
      assertRedisIsolationOrThrow(REDIS_URL, 'F296 B3b-2 durable declared projection delivery');
      redis = new Redis(REDIS_URL, { keyPrefix: TEST_PREFIX, lazyConnect: true, retryStrategy: () => null });
      await redis.connect();
    });

    after(async () => {
      if (redis?.status === 'ready') await redis.quit();
    });

    it('suppresses the same epoch in a second instance and can present again after compaction', async () => {
      const stores = { messageStore: new MessageStore(), threadStore: new ThreadStore() };
      const owner = 'owner-1';
      const thread = stores.threadStore.create(owner, 'F296 presentation');
      const scope = { userId: owner, catId: 'codex', threadId: thread.id };
      const trigger = stores.messageStore.append({
        userId: owner,
        from: { kind: 'user', userId: owner },
        threadId: thread.id,
        content: 'Explain the decision.',
        mentions: [],
        timestamp: 1,
      });
      const epochStore = new RedisContextEpochStore(redis);
      assert.equal(
        await epochStore.compareAndPut(
          {
            scopeKey: contextEpochScopeKey(scope),
            contextEpoch: 11,
            contextMode: 'cold',
            boundRuntimeSessionId: 'native-f296',
            lastTransitionRef: 'provider:start',
            consumedCompactionEventIds: [],
            coldConsumedAtEpoch: 11,
            version: 1,
            updatedAt: 1,
          },
          0,
        ),
        true,
      );
      const prompts = [];
      const deliveries = [];
      const a = instance(redis, stores, scope, trigger, deliveries);
      const b = instance(redis, stores, scope, trigger, deliveries);
      await invoke(a, 'inv-f296-a', stores, scope, trigger, prompts, deliveries);
      await invoke(b, 'inv-f296-b', stores, scope, trigger, prompts, deliveries);
      await b.contextEpochOwner.observeCompaction({
        ...scope,
        event: { eventId: 'compact-1', runtimeSessionId: 'native-f296', evidenceRef: 'provider:compact-1' },
      });
      await invoke(a, 'inv-f296-c', stores, scope, trigger, prompts, deliveries);

      assert.equal(prompts.length, 3);
      assert.match(prompts[0], /<recall-opportunity-pointer/);
      assert.doesNotMatch(prompts[0], /legacy candidate title and summary/);
      assert.doesNotMatch(prompts[1], /<recall-opportunity-pointer/);
      assert.match(prompts[2], /<recall-opportunity-pointer/);
      assert.deepEqual(deliveries, [
        { invocationId: 'inv-f296-a', sessionEpoch: 11, generationId: promptGenerationId(prompts[0]) },
        { invocationId: 'inv-f296-c', sessionEpoch: 12, generationId: promptGenerationId(prompts[2]) },
      ]);
      for (const { sessionEpoch, generationId } of deliveries) {
        const key = 'fixture-presentation:' + sessionEpoch;
        assert.equal(await redis.ttl(key), -1);
        const saved = await redis.get(key);
        assert.equal(JSON.parse(saved).generationId, generationId);
        assert.doesNotMatch(
          saved,
          /legacy candidate|disposition|canonical truth|cue-shared-redis|Explain the decision/,
        );
      }
    });
  },
);
