// F296 AC-A1: heuristic recall bodies must leave the model-facing prompt.
// Both auto-recall surfaces (cold context + SessionBootstrap) may only emit a
// content-free retrieval pointer; candidate titles/snippets/bodies are gone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalTestMessageInput } from './helpers/message-from-fixtures.js';

const { assembleIncrementalContext: assembleRaw } = await import(
  '../dist/domains/cats/services/agents/routing/route-helpers.js'
);
const { recallEvidenceWithProvenance } = await import(
  '../dist/domains/cats/services/agents/routing/context-transport.js'
);
const { buildSessionBootstrap } = await import('../dist/domains/cats/services/session/SessionBootstrap.js');
const { HostTurnLifecycleHooks } = await import(
  '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js'
);
const { LifecycleHookRegistry } = await import('../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js');
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { DeliveryCursorStore } = await import('../dist/domains/cats/services/stores/ports/DeliveryCursorStore.js');

const CANDIDATE_TITLE = 'F091 Secret Sauce Distillation';
const CANDIDATE_SNIPPET = 'Phase C shipped the distillation queue with a nightly rebuild job';

async function deliverSmartWindow(result, candidateCount) {
  const window = result.contextWindowSupplement;
  assert.ok(window, 'actual legacy SMART window must expose an optional slot');
  const registry = new LifecycleHookRegistry();
  const scope = { ownerUserId: 'user-1', threadId: 'thread-1', invocationId: 'turn-1', catId: 'opus', sessionEpoch: 1 };
  const settlements = [];
  const lifetime = new AbortController();
  registry.register(
    { pluginId: 'fixture.provider', pluginInstanceId: 'fixture' },
    [
      {
        type: 'lifecycle-hook',
        id: 'window',
        hook: 'turn.init',
        method: 'window',
        providerPresentation: true,
      },
    ],
    async (_instance, _method, payload) => {
      if (payload.phase === 'settle_presentation') {
        settlements.push(...payload.deliveredRefs);
        return { settledRefs: payload.deliveredRefs };
      }
      const now = Date.now();
      const expiresAt = now + 10_000;
      const { subjectKey, tokenBudget } = window.signal;
      const asOf = { kind: 'as_of', value: now };
      return {
        fragments: [],
        presentationPlan: {
          attemptRef: payload.presentation.attemptRef,
          omitted: [],
          offers: [
            {
              opaqueRef: 'fixture-window-pointer',
              validFrom: now,
              expiresAt,
              envelope: {
                candidate: { subjectKey, asOf, sourceTier: 'T2', requested: 'pointer', epistemicCeiling: 'pointer' },
                segments: {
                  pointer: `[Related evidence — pointer only]\n${candidateCount} candidates. Use cat_cafe_search_evidence.`,
                },
                admission: {
                  opportunityId: 'fixture',
                  opportunityKind: 'recall',
                  producerOwner: 'fixture.provider',
                  consumerScope: {
                    kind: 'invocation',
                    ownerUserId: scope.ownerUserId,
                    threadId: scope.threadId,
                    invocationId: scope.invocationId,
                  },
                  entryVersion: 'fixture-v1',
                  subjectKey,
                  asOf,
                  sourceRefs: Array.from({ length: candidateCount }, (_, index) => `ref-${index}`),
                  eligibleSurfaces: ['dynamic_context', 'pointer'],
                  presentationPolicyRef: 'fixture',
                  tokenBudget,
                  expiresAt,
                  dedupeKey: subjectKey,
                  invalidators: [{ owner: 'fixture.provider', ref: 'fixture-window' }],
                  epistemicCeiling: 'pointer',
                },
              },
            },
          ],
        },
      };
    },
    lifetime.signal,
  );
  const hooks = new HostTurnLifecycleHooks(registry, () => true);
  const fragments = await hooks.collectTurnInit({
    ...scope,
    triggerMessage: { id: 'trigger', text: 'fixture message', origin: 'human' },
    recentMessageRefs: [],
    turnSignals: { contextWindow: window.signal },
    presentationBudget: { maxChars: 1000, maxFragments: 1 },
  });
  assert.equal(fragments.length, 1);
  const context = hooks.projectContextWindow(result.contextText, window, fragments);
  return {
    text: [context, ...fragments.map(({ fragment }) => fragment.text)].join('\n'),
    settlements,
    async acknowledge() {
      await hooks.settleProviderDelivery(fragments, {
        generationId: `sha256:${'a'.repeat(64)}`,
        occurredAt: Date.now(),
      });
      lifetime.abort();
    },
  };
}

function mockMsg(overrides) {
  return canonicalTestMessageInput({
    threadId: overrides.threadId ?? 'thread-1',
    userId: overrides.userId ?? 'user-1',
    catId: overrides.catId ?? null,
    content: overrides.content ?? 'test message',
    mentions: [],
    timestamp: overrides.timestamp ?? Date.now(),
  });
}

function seedMessages(messageStore, count) {
  const baseTs = Date.now() - count * 60_000;
  for (let i = 0; i < count; i++) {
    messageStore.append(
      mockMsg({ content: `message ${i} about Redis and deployment`, timestamp: baseTs + i * 60_000 }),
    );
  }
}

function mockThreadStore(title = 'Redis deployment thread') {
  return {
    get: async () => ({ id: 'thread-1', title, userId: 'user-1', createdAt: Date.now() }),
    create: async () => ({}),
    list: async () => [],
    listByProject: async () => [],
    addParticipants: async () => {},
    getParticipants: async () => [],
    getParticipantsWithActivity: async () => [],
    updateParticipantActivity: async () => {},
    updateLastActive: async () => {},
    getThreadMemory: async () => null,
    updateThreadMemory: async () => {},
  };
}

function mockEvidenceStore(count = 3) {
  return {
    search: async () =>
      Array.from({ length: count }, (_, i) => ({
        anchor: `F09${i}`,
        kind: 'feature',
        status: 'active',
        title: `${CANDIDATE_TITLE} #${i}`,
        summary: `${CANDIDATE_SNIPPET} (${i})`,
        sourcePath: `docs/features/F09${i}.md`,
        keywords: [],
      })),
    upsert: async () => {},
    deleteByAnchor: async () => {},
    getByAnchor: async () => null,
    health: async () => true,
    initialize: async () => {},
  };
}

function buildDeps(messageStore, deliveryCursorStore, options = {}) {
  return {
    services: {},
    invocationDeps: { threadStore: options.threadStore ?? mockThreadStore() },
    messageStore,
    deliveryCursorStore,
    evidenceStore: options.evidenceStore,
  };
}

function assembleIncrementalContext(deps) {
  return assembleRaw(deps, 'user-1', 'thread-1', 'opus', undefined, undefined, {
    effectiveMaxContextTokens: 500_000,
  });
}

const HC_CONFIG = {
  maxEvidenceHits: 3,
  evidenceRecallTimeoutMs: 500,
};

describe('F296 AC-A1: heuristic recall bodies exit the model prompt', () => {
  test('cold context: candidate titles and snippets never reach the prompt', async () => {
    const messageStore = new MessageStore();
    seedMessages(messageStore, 20);
    const deps = buildDeps(messageStore, new DeliveryCursorStore(), { evidenceStore: mockEvidenceStore(3) });

    const result = await assembleIncrementalContext(deps);

    assert.ok(result.contextText.includes('智能窗口'), 'precondition: cold smart-window path');
    const { text, acknowledge } = await deliverSmartWindow(result, 3);
    await acknowledge();
    assert.ok(!text.includes(CANDIDATE_TITLE), 'candidate title must not be injected');
    assert.ok(!text.includes(CANDIDATE_SNIPPET), 'candidate snippet must not be injected');
    assert.ok(!text.includes('[Evidence:'), 'legacy evidence body line must be gone');
    assert.match(text, /\[Related evidence — pointer only\]/, 'content-free pointer must remain');
    assert.match(text, /cat_cafe_search_evidence/, 'pointer must carry an exact drill tool');
    assert.match(text, /3/, 'pointer may state the content-free candidate count');
  });

  test('cold context: coverage map carries no candidate body, only a pointer count', async () => {
    const messageStore = new MessageStore();
    seedMessages(messageStore, 20);
    const deps = buildDeps(messageStore, new DeliveryCursorStore(), { evidenceStore: mockEvidenceStore(2) });

    const result = await assembleIncrementalContext(deps);

    const { text, acknowledge } = await deliverSmartWindow(result, 2);
    await acknowledge();
    assert.match(text, /"recallPointer":\{"candidateCount":2\}/);
    const serialized = JSON.stringify(result.coverageMap);
    assert.ok(!serialized.includes(CANDIDATE_TITLE), 'coverage map must not carry candidate titles');
    assert.ok(!serialized.includes(CANDIDATE_SNIPPET), 'coverage map must not carry candidate snippets');
    assert.equal(result.coverageMap.recallPointer.candidateCount, 2, 'content-free count is retained');
    assert.equal(
      /** @type {Record<string, unknown>} */ (result.coverageMap).retrievalHints,
      undefined,
      'title-bearing retrievalHints field is removed from the contract',
    );
  });

  test('cold context: F263 trace records a pointer, not presented candidate bodies', async () => {
    const messageStore = new MessageStore();
    seedMessages(messageStore, 20);
    const deps = buildDeps(messageStore, new DeliveryCursorStore(), { evidenceStore: mockEvidenceStore(3) });

    const result = await assembleIncrementalContext(deps);
    const delivered = await deliverSmartWindow(result, 3);
    assert.deepEqual(delivered.settlements, []);
    await delivered.acknowledge();
    assert.deepEqual(delivered.settlements, ['fixture-window-pointer']);
  });

  test('recall producer returns content-free coordinates only', async () => {
    const result = await recallEvidenceWithProvenance(
      mockEvidenceStore(2),
      'Redis deployment thread',
      'how do we handle Redis?',
      [],
      HC_CONFIG,
    );

    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(CANDIDATE_TITLE), 'producer must not return candidate titles');
    assert.ok(!serialized.includes(CANDIDATE_SNIPPET), 'producer must not return candidate summaries');
    assert.equal(result.candidates.length, 2);
    assert.deepEqual(Object.keys(result.candidates[0]).sort(), ['anchor', 'docKind', 'rank', 'sourcePath']);
  });

  test('SessionBootstrap exposes only optional continuation capacity for an admitted producer', async () => {
    const sessions = [
      { id: 'sess-0', catId: 'opus', threadId: 'thread-1', status: 'sealed', seq: 0 },
      { id: 'sess-1', catId: 'opus', threadId: 'thread-1', status: 'active', seq: 1 },
    ];
    const options = {
      sessionChainStore: {
        getActive: () => sessions[1],
        getChain: () => sessions,
      },
      transcriptReader: { readDigest: async () => null },
      threadStore: {
        get: async () => assert.fail('Host bootstrap no longer performs a title lookup'),
        getThreadMemory: async () => null,
      },
    };
    const result = await buildSessionBootstrap(options, 'opus', 'thread-1');
    assert.ok(result.optionalContextTokenBudget > 0);
    assert.match(result.text, /Session Continuity/);
    const hot = await buildSessionBootstrap(
      { ...options, contextProjection: { contextMode: 'hot' } },
      'opus',
      'thread-1',
    );
    assert.equal(hot, null);
  });

  test('no bypass: route-serial / route-parallel own no second recall-body producer', () => {
    const routingDir = fileURLToPath(new URL('../src/domains/cats/services/agents/routing/', import.meta.url));
    for (const file of ['route-serial.ts', 'route-parallel.ts']) {
      const source = readFileSync(`${routingDir}${file}`, 'utf8');
      assert.ok(!source.includes('recallEvidence'), `${file} must not run its own evidence recall`);
      assert.ok(!source.includes('[Related evidence'), `${file} must not format its own evidence section`);
      assert.ok(
        !source.includes('[Project Knowledge Recall'),
        `${file} must not format its own knowledge recall section`,
      );
    }
  });
});
