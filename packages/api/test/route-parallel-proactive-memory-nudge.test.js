import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { authorizeConversationLifecycle } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-trigger.js';
import { promptGenerationId } from '../dist/domains/cats/services/agents/invocation/provider-presentation-delivery.js';
import { routeParallel } from '../dist/domains/cats/services/agents/routing/route-parallel.js';
import { DraftStore } from '../dist/domains/cats/services/stores/ports/DraftStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

for (const parentInvocationId of ['queue-parent-attempt', undefined]) {
  test(
    'parallel declared offers settle one shared receipt with ' +
      (parentInvocationId ? 'the Queue parent' : 'a standalone group'),
    async (t) => {
      const owner = 'owner-1';
      const members = ['opus', 'codex'];
      const threadStore = new ThreadStore();
      const messageStore = new MessageStore();
      const thread = threadStore.create(owner, 'Owned conversation');
      const trigger = messageStore.append({
        userId: owner,
        from: { kind: 'user', userId: owner },
        threadId: thread.id,
        timestamp: Date.now(),
        mentions: members,
        content: 'Compare these findings.',
      });

      const directory = await mkdtemp(join(tmpdir(), 'parallel-receipts-'));
      const path = join(directory, 'receipts.sqlite');
      const db = new Database(path);
      t.after(async () => {
        db.close();
        await unlink(path);
        await rmdir(directory);
      });
      db.exec('CREATE TABLE receipt (route_group TEXT PRIMARY KEY, request_generation TEXT NOT NULL)');
      const finalize = db.prepare('INSERT OR IGNORE INTO receipt VALUES (?, ?)');
      const count = db.prepare('SELECT count(*) FROM receipt').pluck();

      const invocationOffers = new Map();
      const providerBodies = new Map();
      const acknowledgements = [];
      const projection = '[test-hook] One shared pointer for this route.';
      const lifecycle = new LifecycleHookRegistry();
      lifecycle.register(
        { pluginId: 'fixture.parallel', pluginInstanceId: 'fixture.parallel:test' },
        [
          {
            type: 'lifecycle-hook',
            id: 'projection',
            hook: 'turn.init',
            method: 'fixture.project',
            providerPresentation: true,
          },
        ],
        async (_instance, _method, payload) => {
          const { ownerUserId, catId, threadId, invocationId } = payload;
          assert.equal(ownerUserId, owner);
          assert.equal(threadId, thread.id);
          if (payload.phase === 'settle_presentation') {
            const group = invocationOffers.get(invocationId);
            assert.ok(group);
            assert.deepEqual(payload.deliveredRefs, ['shared-pointer']);
            assert.ok(providerBodies.has(catId));
            assert.equal(payload.delivery.generationId, promptGenerationId(providerBodies.get(catId)));
            acknowledgements.push({ catId, inserted: finalize.run(group, payload.delivery.generationId).changes });
            return { settledRefs: payload.deliveredRefs };
          }

          const { routeGroupId: group, routeTopology } = payload.turnSignals;
          assert.equal(typeof group, 'string');
          assert.ok(group.length > 0);
          assert.equal(routeTopology, 'parallel');
          assert.deepEqual(payload.triggerMessage, { id: trigger.id, text: trigger.content, origin: 'human' });
          invocationOffers.set(invocationId, group);
          const validFrom = Date.now();
          const expiresAt = validFrom + 30_000;
          const asOf = { kind: 'version', value: 'fixture-v1' };
          const subjectKey = 'shared-pointer';
          return {
            fragments: [],
            presentationPlan: {
              attemptRef: payload.presentation.attemptRef,
              omitted: [],
              offers: [
                {
                  opaqueRef: subjectKey,
                  validFrom,
                  expiresAt,
                  envelope: {
                    candidate: {
                      subjectKey,
                      asOf,
                      sourceTier: 'T2',
                      requested: 'pointer',
                      epistemicCeiling: 'pointer',
                    },
                    segments: { pointer: projection },
                    admission: {
                      opportunityId: subjectKey,
                      opportunityKind: 'recall',
                      producerOwner: 'fixture.parallel',
                      consumerScope: { kind: 'invocation', ownerUserId, threadId, invocationId },
                      entryVersion: 'fixture-v1',
                      subjectKey,
                      asOf,
                      sourceRefs: [trigger.id],
                      eligibleSurfaces: ['dynamic_context', 'pointer'],
                      presentationPolicyRef: 'fixture',
                      tokenBudget: 40,
                      dedupeKey: subjectKey,
                      expiresAt,
                      invalidators: [{ owner: 'fixture.parallel', ref: trigger.id }],
                      epistemicCeiling: 'pointer',
                    },
                  },
                },
              ],
            },
          };
        },
        t.signal,
      );

      const services = Object.fromEntries(
        members.map((catId) => [
          catId,
          {
            async *invoke(prompt, options) {
              await options.beforeProviderLaunch({
                v: 1,
                message: { body: prompt },
                nativeInstructions: [],
                runtime: {},
                tools: { finalSurface: 'unknown' },
                providerNativeVisibility: 'unknown',
              });
              if (providerBodies.size === 0) assert.equal(count.get(), 0);
              assert.equal(providerBodies.has(catId), false);
              providerBodies.set(catId, prompt);
              yield { type: 'text', catId, content: catId + ' reply', timestamp: Date.now() };
              yield { type: 'done', catId, timestamp: Date.now() };
            },
          },
        ]),
      );
      const deps = {
        services,
        messageStore,
        invocationDeps: {
          registry: new InvocationRegistry(),
          sessionManager: {
            get: async () => null,
            getOrCreate: async () => ({}),
            resolveWorkingDirectory: () => directory,
          },
          threadStore,
          messageStore,
          apiUrl: 'http://127.0.0.1:3004',
          turnLifecycleHooks: new HostTurnLifecycleHooks(
            lifecycle,
            authorizeConversationLifecycle({ threadStore, messageStore }, owner),
          ),
        },
        draftStore: new DraftStore(),
        socketManager: { broadcastToRoom() {} },
      };

      const events = await Array.fromAsync(
        routeParallel(deps, members, trigger.content, owner, thread.id, {
          ...(parentInvocationId ? { parentInvocationId, routingQueueSource: 'user' } : {}),
          currentUserMessageId: trigger.id,
          ownerAuthProvenance: 'strict',
          humanDispositionInvocationOrigin: parentInvocationId ? 'queue_replay' : 'direct_owner',
        }),
      );
      assert.deepEqual(
        events.filter(({ type }) => type === 'error'),
        [],
      );
      assert.equal(invocationOffers.size, 2);
      const groups = [...new Set(invocationOffers.values())];
      assert.equal(groups.length, 1);
      const [routeGroupId] = groups;
      if (parentInvocationId) assert.equal(routeGroupId, parentInvocationId);
      else assert.equal(invocationOffers.has(routeGroupId), false);
      for (const catId of members) assert.equal(providerBodies.get(catId)?.split(projection).length, 2);
      assert.deepEqual(acknowledgements.map(({ catId }) => catId).sort(), [...members].sort());
      assert.deepEqual(acknowledgements.map(({ inserted }) => inserted).sort(), [0, 1]);
      const reopened = new Database(path, { readonly: true, fileMustExist: true });
      try {
        assert.deepEqual(reopened.prepare('SELECT route_group FROM receipt').pluck().all(), [routeGroupId]);
      } finally {
        reopened.close();
      }
    },
  );
}
