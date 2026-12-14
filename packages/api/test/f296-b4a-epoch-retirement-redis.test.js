/**
 * F296 B4a: context epoch is the presentation ledger's write fence.
 *
 * The ContextEpochStore CAS and generation retirement must be one Redis
 * operation. Presentation reserve/commit must independently prove that their
 * write epoch is still current, otherwise a late prompt can recreate the exact
 * generation the CAS just retired.
 *
 * Runs only against an isolated test Redis (test:redis); an inherited address never qualifies.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import Redis from 'ioredis';
import { assertRedisIsolationOrThrow, redisIsolationSkipReason } from './helpers/redis-test-helpers.js';
import './helpers/setup-cat-registry.js';
import { randomUUID } from 'node:crypto';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { authorizeConversationLifecycle } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-trigger.js';
import { promptGenerationId } from '../dist/domains/cats/services/agents/invocation/provider-presentation-delivery.js';
import {
  ContextEpochOwner,
  contextEpochScopeKey,
} from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

const TEST_PREFIX = 'test:f296-b4a-epoch-retirement:' + randomUUID() + ':';

const REDIS_URL = process.env.REDIS_URL;

describe(
  'F296 B4a: epoch-fenced presentation generation retirement',
  { skip: redisIsolationSkipReason(REDIS_URL) },
  () => {
    /** @type {import('ioredis').default} */
    let redis;
    let epochStore;
    let ledgerStore;
    let PresentationLedgerKeys;
    let presentationLedgerScopeKey;
    let invokeSingleCat;
    let scopeSequence = 0;

    before(async () => {
      assertRedisIsolationOrThrow(REDIS_URL, 'F296 B4a: epoch-fenced presentation generation retirement');
      const redisUrl = REDIS_URL;
      redis = new Redis(redisUrl, { keyPrefix: TEST_PREFIX, lazyConnect: true, retryStrategy: () => null });
      await redis.connect();

      const [{ RedisContextEpochStore }, { RedisPresentationLedgerStore }, keys, ledgerKey, invocationModule] =
        await Promise.all([
          import('../dist/domains/cats/services/stores/redis/RedisContextEpochStore.js'),
          import('../dist/domains/cats/services/stores/redis/RedisPresentationLedgerStore.js'),
          import('../dist/domains/cats/services/stores/redis-keys/presentation-ledger-keys.js'),
          import('../dist/domains/cats/services/session/context/ledger-key.js'),
          import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'),
        ]);
      epochStore = new RedisContextEpochStore(redis);
      ledgerStore = new RedisPresentationLedgerStore(redis);
      PresentationLedgerKeys = keys.PresentationLedgerKeys;
      presentationLedgerScopeKey = ledgerKey.presentationLedgerScopeKey;
      invokeSingleCat = invocationModule.invokeSingleCat;
    });

    after(async () => {
      if (redis?.status === 'ready') {
        const keys = await redis.keys(`${TEST_PREFIX}*`);
        if (keys.length > 0) {
          const transaction = redis.multi();
          for (const key of keys) {
            transaction.del(key.startsWith(TEST_PREFIX) ? key.slice(TEST_PREFIX.length) : key);
          }
          await transaction.exec();
        }
        await redis.quit();
      }
    });

    function nextScope(label) {
      scopeSequence += 1;
      return `owner::codex::thread-${label}-${scopeSequence}`;
    }

    function epochRecord(scopeKey, contextEpoch, version) {
      return {
        scopeKey,
        contextEpoch,
        contextMode: 'cold',
        lastTransitionRef: `test:epoch-${contextEpoch}`,
        consumedCompactionEventIds: [],
        version,
        updatedAt: contextEpoch,
      };
    }

    function address(scopeKey, writeEpoch, entryField = 'projection') {
      return {
        scopeKey: presentationLedgerScopeKey({ scopeKey, contextEpoch: writeEpoch }),
        contextScopeKey: scopeKey,
        writeEpoch,
        entryField,
      };
    }

    function generationKey(scopeKey, epoch) {
      return PresentationLedgerKeys.generation(presentationLedgerScopeKey({ scopeKey, contextEpoch: epoch }));
    }

    async function seedEpoch(scopeKey, epoch = 1) {
      assert.equal(await epochStore.compareAndPut(epochRecord(scopeKey, epoch, 1), 0), true);
    }

    async function advanceEpoch(scopeKey, fromEpoch = 1, fromVersion = 1) {
      return epochStore.compareAndPut(epochRecord(scopeKey, fromEpoch + 1, fromVersion + 1), fromVersion);
    }

    function reserveInput(token = 'reservation-1') {
      return {
        token,
        nowMs: 1_000,
        expiresAtMs: 10_000,
        promptGenerationId: 'prompt-generation-1',
      };
    }

    function commitInput(token = 'reservation-1') {
      return {
        token,
        deliveredAtMs: 2_000,
        promptGenerationId: 'prompt-generation-1',
        providerAdapterId: 'codex/app_server',
      };
    }

    it('reserve-before-CAS: advancing N to N+1 atomically deletes exact generation N', async () => {
      const scopeKey = nextScope('reserve-before-cas');
      await seedEpoch(scopeKey);
      assert.equal(await ledgerStore.reserve(address(scopeKey, 1), reserveInput()), 'reserved');
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 1);

      assert.equal(await advanceEpoch(scopeKey), true);
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 0);
    });

    it('CAS-before-reserve: a late reserve for N is fenced and cannot recreate N', async () => {
      const scopeKey = nextScope('cas-before-reserve');
      await seedEpoch(scopeKey);
      assert.equal(await advanceEpoch(scopeKey), true);

      assert.equal(await ledgerStore.reserve(address(scopeKey, 1), reserveInput()), 'context_epoch_retired');
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 0);
    });

    it('commit-before-CAS: a delivered generation is retired by the successful advance', async () => {
      const scopeKey = nextScope('commit-before-cas');
      await seedEpoch(scopeKey);
      const ledgerAddress = address(scopeKey, 1);
      assert.equal(await ledgerStore.reserve(ledgerAddress, reserveInput()), 'reserved');
      assert.equal(await ledgerStore.commit(ledgerAddress, commitInput()), 'committed');

      assert.equal(await advanceEpoch(scopeKey), true);
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 0);
    });

    it('CAS-before-commit: a late commit is bounded as context_epoch_retired and cannot revive N', async () => {
      const scopeKey = nextScope('cas-before-commit');
      await seedEpoch(scopeKey);
      const ledgerAddress = address(scopeKey, 1);
      assert.equal(await ledgerStore.reserve(ledgerAddress, reserveInput()), 'reserved');
      assert.equal(await advanceEpoch(scopeKey), true);

      assert.equal(await ledgerStore.commit(ledgerAddress, commitInput()), 'context_epoch_retired');
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 0);
    });

    it('CAS failure does not delete the exact generation', async () => {
      const scopeKey = nextScope('cas-failure');
      await seedEpoch(scopeKey);
      assert.equal(await ledgerStore.reserve(address(scopeKey, 1), reserveInput()), 'reserved');

      assert.equal(await epochStore.compareAndPut(epochRecord(scopeKey, 2, 1), 0), false);
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 1);
    });

    it('a successful advance deletes only N and preserves current/future sentinel generations', async () => {
      const scopeKey = nextScope('sentinels');
      await seedEpoch(scopeKey);
      await redis.hset(generationKey(scopeKey, 1), 'sentinel', 'retired');
      await redis.hset(generationKey(scopeKey, 2), 'sentinel', 'current');
      await redis.hset(generationKey(scopeKey, 3), 'sentinel', 'future');

      assert.equal(await advanceEpoch(scopeKey), true);
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 0);
      assert.equal(await redis.hget(generationKey(scopeKey, 2), 'sentinel'), 'current');
      assert.equal(await redis.hget(generationKey(scopeKey, 3), 'sentinel'), 'future');
    });

    it('a retired delivery commit preserves the confirmed provider result and both declared receipts', async () => {
      const threadStore = new ThreadStore();
      const messageStore = new MessageStore();
      const owner = 'owner-b4a';
      const thread = threadStore.create(owner, 'F296 epoch race');
      const scope = { userId: owner, threadId: thread.id, catId: 'codex' };
      const trigger = messageStore.append({
        userId: owner,
        threadId: thread.id,
        from: { kind: 'user', userId: owner },
        content: 'Explain this decision.',
        mentions: [],
        timestamp: 1,
      });
      const scopeKey = contextEpochScopeKey(scope);
      assert.equal(
        await epochStore.compareAndPut({ ...epochRecord(scopeKey, 1, 1), boundRuntimeSessionId: 'native-b4a' }, 0),
        true,
      );
      const registry = new LifecycleHookRegistry();
      const refs = ['related-source', 'opening-note'];
      const attemptedCommits = [];
      const acknowledged = [];
      registry.register(
        { pluginId: 'fixture.lifecycle', pluginInstanceId: 'fixture.lifecycle:b4a' },
        [
          {
            type: 'lifecycle-hook',
            hook: 'turn.init',
            id: 'test-opening',
            method: 'fixture.open',
            providerPresentation: true,
          },
        ],
        async (_id, _method, payload) => {
          assert.equal(payload.ownerUserId, owner);
          assert.equal(payload.threadId, thread.id);
          assert.equal(payload.sessionEpoch, 1);
          if (payload.phase === 'settle_presentation') {
            assert.deepEqual(payload.deliveredRefs, refs);
            const { generationId } = payload.delivery;
            acknowledged.push(generationId);
            for (const ref of payload.deliveredRefs) {
              attemptedCommits.push(
                await ledgerStore.commit(address(scopeKey, 1, ref), {
                  ...commitInput(ref),
                  promptGenerationId: payload.attemptRef,
                }),
              );
            }
            return { settledRefs: [] };
          }

          assert.deepEqual(payload.triggerMessage, { id: trigger.id, text: trigger.content, origin: 'human' });
          const { attemptRef } = payload.presentation;
          const validFrom = Date.now();
          const expiresAt = validFrom + 30_000;
          for (const ref of refs) {
            assert.equal(
              await ledgerStore.reserve(address(scopeKey, 1, ref), {
                ...reserveInput(ref),
                promptGenerationId: attemptRef,
              }),
              'reserved',
            );
          }
          return {
            fragments: [],
            presentationPlan: {
              attemptRef,
              omitted: [],
              offers: refs.map((ref) => {
                const asOf = { kind: 'version', value: 'fixture-v1' };
                return {
                  opaqueRef: ref,
                  validFrom,
                  expiresAt,
                  envelope: {
                    candidate: {
                      subjectKey: ref,
                      asOf,
                      sourceTier: 'T2',
                      requested: 'pointer',
                      epistemicCeiling: 'pointer',
                    },
                    segments: { pointer: '[' + ref + ']' },
                    admission: {
                      opportunityId: ref,
                      opportunityKind: 'recall',
                      producerOwner: 'fixture.lifecycle',
                      consumerScope: {
                        kind: 'invocation',
                        ownerUserId: owner,
                        threadId: thread.id,
                        invocationId: payload.invocationId,
                      },
                      entryVersion: 'fixture-v1',
                      subjectKey: ref,
                      asOf,
                      sourceRefs: [trigger.id],
                      eligibleSurfaces: ['dynamic_context', 'pointer'],
                      presentationPolicyRef: 'fixture',
                      tokenBudget: 40,
                      dedupeKey: ref,
                      expiresAt,
                      invalidators: [{ owner: 'fixture.lifecycle', ref: trigger.id }],
                      epistemicCeiling: 'pointer',
                    },
                  },
                };
              }),
            },
          };
        },
        new AbortController().signal,
      );
      const runtime = { provider: 'openai', carrier: 'exec_json' };
      const prompts = [];
      const service = {
        contextCapability: () => ({
          ...runtime,
          reportsRuntimeWindow: true,
          authoritativeUsage: true,
          usageTelemetry: 'available',
          nativeWindowControl: true,
          nativeCompressionControl: true,
          observesCompression: true,
          reason: 'fixture',
        }),
        async *invoke(prompt, options) {
          prompts.push(prompt);
          for (const ref of refs) assert.ok(prompt.includes('[' + ref + ']'));
          await options.beforeProviderLaunch({
            v: 1,
            message: { body: prompt },
            nativeInstructions: [],
            runtime,
            tools: { finalSurface: 'unknown' },
            providerNativeVisibility: 'unsupported',
          });
          assert.deepEqual(attemptedCommits, []);
          assert.equal(await redis.exists(generationKey(scopeKey, 1)), 1);
          const current = await epochStore.get(scopeKey);
          assert.equal(current?.contextEpoch, 1);
          assert.equal(await advanceEpoch(scopeKey, current.contextEpoch, current.version), true);
          yield { type: 'text', catId: scope.catId, content: 'substantive-once', timestamp: Date.now() };
          yield { type: 'done', catId: scope.catId, timestamp: Date.now() };
        },
      };
      const contextEpochOwner = new ContextEpochOwner(epochStore);
      const turnLifecycleHooks = new HostTurnLifecycleHooks(
        registry,
        authorizeConversationLifecycle({ threadStore, messageStore }, owner),
      );
      const messages = [];
      for await (const message of invokeSingleCat(
        {
          registry: { create: async () => ({ invocationId: 'inv-f296-b4a', callbackToken: 'token-f296-b4a' }) },
          sessionManager: {
            get: async () => undefined,
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => process.cwd(),
          },
          threadStore,
          messageStore,
          apiUrl: 'http://127.0.0.1:3004',
          turnLifecycleHooks,
          contextEpochOwner: {
            resolve: (input) =>
              contextEpochOwner.resolve({
                ...input,
                disposition: {
                  state: 'resumed',
                  reason: 'resume_confirmed',
                  evidenceRef: 'provider:resume',
                  runtimeSessionId: 'native-b4a',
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
        messages.push(message);
      }

      assert.equal(prompts.length, 1, 'the provider generation must not rerun');
      assert.equal(
        messages.filter((message) => message.type === 'text' && message.content === 'substantive-once').length,
        1,
      );
      assert.deepEqual(acknowledged, [promptGenerationId(prompts[0])]);
      assert.deepEqual(
        attemptedCommits,
        refs.map(() => 'context_epoch_retired'),
      );
      assert.equal(await redis.exists(generationKey(scopeKey, 1)), 0, 'the retired generation must not revive');
    });
  },
);
