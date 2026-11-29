// F296 AC-B6 for standing per-turn surfaces on a continuity-capable carrier.
//
// Measured before this change (opus55 session 1f770617…, 53 message turns):
// the L0 staging layer was byte-identical 53 times, the matter directory body
// was re-sent 40 times although most turns only bumped one or two page
// revisions. Every turn arrived as cold/unknown/carrier_unsupported.
//
// Contract under test:
//   * hot eligibility needs the authoritative compaction hooks on the launch;
//   * same `contextEpoch` + unchanged content → the body is not repeated;
//   * the directory's two You-approved opening lines (#7160) stay every turn;
//   * the shared-notebook staging line stays every turn (it is the directory's pointer);
//   * a changed page revision is presented again, unchanged pages are not;
//   * a new epoch (fresh / replaced / unknown / compaction) re-sends everything;
//   * a failed delivery leaves the body owed for the next turn.
import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { after, describe, mock, test } from 'node:test';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { decideStandingSurfaces } from '../dist/domains/cats/services/agents/invocation/standing-surface-presentation.js';
import { _resetStagingCache } from '../dist/domains/cats/services/context/StagingContent.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { PresentationLedger } from '../dist/domains/cats/services/session/context/PresentationLedger.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { InMemoryPresentationLedgerStore } from '../dist/domains/cats/services/stores/ports/PresentationLedgerStore.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';

const RUNTIME = 'runtime-claude-sdk';

// Exercise delivery semantics with an in-memory document, independent of the home's private staging text.
const stagingFixture = `---
staging_version: 1
hard_cap_tokens: 2000
items:
  - id: standing-fixture
    family: shared
    estimated_tokens: 20
---
**Standing surface fixture**: Synthetic staging body.

**全家共用的记事本**：Synthetic notebook entry point.
`;
const originalReadFileSync = fs.readFileSync;
const stagingRead = mock.method(fs, 'readFileSync', (path, ...args) =>
  String(path).replaceAll('\\', '/').endsWith('/cat-cafe-skills/refs/l0-staging-content.md')
    ? stagingFixture
    : originalReadFileSync(path, ...args),
);
syncBuiltinESMExports();
_resetStagingCache();
after(() => {
  stagingRead.mock.restore();
  syncBuiltinESMExports();
  _resetStagingCache();
});

/** One ordinary presentation per turn, so the original delivery path has a reservation of its own. */
function memoryCue(serverScope) {
  const opportunityId = `opp-${serverScope.invocationId}`;
  const promptSegment = `[recall] ${serverScope.invocationId}`;
  const deliveryReceipt = {
    cueId: `cue-${serverScope.invocationId}`,
    event: {
      cueId: `cue-${serverScope.invocationId}`,
      opportunityId,
      scope: serverScope,
      resolverFamily: 'project_knowledge',
      sourceAnchor: `feature:F296:${serverScope.invocationId}`,
      sourceRevision: 'revision-1',
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: 5,
      resolverVersion: 1,
      occurredAt: 1,
    },
  };
  const asOf = { kind: 'version', value: 'revision-1' };
  return {
    promptSegment,
    admittedOpportunityIds: [opportunityId],
    omittedOpportunityIds: [],
    deliveryReceipts: [deliveryReceipt],
    presentationEnvelopes: [
      {
        candidate: {
          subjectKey: deliveryReceipt.event.sourceAnchor,
          asOf,
          sourceTier: 'T2',
          requested: 'pointer',
          epistemicCeiling: 'pointer',
        },
        segments: { pointer: promptSegment },
        admission: {
          opportunityId,
          opportunityKind: 'recall',
          producerOwner: 'project_knowledge',
          consumerScope: { kind: 'invocation', ...serverScope },
          entryVersion: 'test-recall:1',
          subjectKey: deliveryReceipt.event.sourceAnchor,
          asOf,
          sourceRefs: [deliveryReceipt.event.sourceAnchor],
          eligibleSurfaces: ['dynamic_context', 'pointer'],
          presentationPolicyRef: 'F296.OpportunityPresentation',
          tokenBudget: 300,
          dedupeKey: opportunityId,
          expiresAt: Date.now() + 60_000,
          invalidators: [{ owner: 'project_knowledge', ref: 'source_corrected' }],
          epistemicCeiling: 'pointer',
        },
        receipt: deliveryReceipt,
      },
    ],
  };
}

function harness({ wrapLedger = (ledger) => ledger, withoutCompactionHooks = false, sessionChainStore } = {}) {
  const epochStore = new InMemoryContextEpochStore();
  const ledger = new PresentationLedger(new InMemoryPresentationLedgerStore(epochStore));
  const pages = new Map([
    ['matter-a', { title: 'Alpha page', revision: 1 }],
    ['matter-b', { title: 'Bravo page', revision: 1 }],
  ]);
  const prompts = [];
  const outputs = [];
  let failOriginalReserve = false;
  let compactNext = false;
  let nextEvidence = { kind: 'started', runtimeSessionId: RUNTIME };
  let failNextDelivery = false;
  const deps = {
    registry: {
      create: async () => ({ invocationId: `inv-${prompts.length + 1}`, callbackToken: 't' }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    sessionManager: {
      get: async () => (prompts.length === 0 ? undefined : RUNTIME),
      getOrCreate: async () => ({}),
      store: async () => {},
      delete: async () => {},
      resolveWorkingDirectory: () => '/tmp/test',
    },
    threadStore: null,
    ...(sessionChainStore ? { sessionChainStore } : {}),
    apiUrl: 'http://127.0.0.1:3004',
    // Production wires in-process compaction hooks for agent_sdk; without them
    // the carrier cannot observe authoritative compaction and stays cold.
    ...(withoutCompactionHooks
      ? {}
      : { claudeCompactionHooks: () => ({ preCompact: async () => {}, postCompactContext: async () => undefined }) }),
    contextEpochOwner: new ContextEpochOwner(epochStore),
    presentationLedger: wrapLedger({
      reserve: async (presentation, scope, prompt) => {
        // The original presentation reserves under a content-hash generation;
        // standing surfaces reserve under `standing:<invocation>:<n>`.
        if (failOriginalReserve && !prompt.promptGenerationId.startsWith('standing:')) {
          failOriginalReserve = false;
          throw new Error('original_presentation_reserve_failed');
        }
        return ledger.reserve(presentation, scope, prompt);
      },
      commit: (...args) => ledger.commit(...args),
      release: (...args) => ledger.release(...args),
    }),
    memoryCuePromptService: { resolve: async ({ serverScope }) => memoryCue(serverScope) },
    matterMemoryService: {
      async catalog() {
        return {
          items: [...pages].map(([matterId, page]) => ({
            matterId,
            title: page.title,
            revision: page.revision,
            entryCount: 1,
            updatedAt: page.revision,
          })),
        };
      },
    },
  };
  const service = {
    contextCapability: () => ({
      provider: 'anthropic',
      carrier: 'agent_sdk',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: false,
      nativeCompressionControl: false,
      observesCompression: true,
      reason: 'standing-surface dedupe test',
    }),
    async *invoke(prompt) {
      // Cold path: the carrier could not prove continuity for this launch.
      prompts.push(prompt);
      yield { type: 'text', catId: 'opus', content: 'ok', timestamp: Date.now() };
      yield { type: 'done', catId: 'opus', timestamp: Date.now() };
    },
    async *invokeWithContinuityPreflight(preflight) {
      const settled = await preflight.settle({ evidence: nextEvidence });
      prompts.push(settled.prompt);
      if (failNextDelivery) {
        failNextDelivery = false;
        yield { type: 'error', catId: 'opus', error: 'provider rejected before output', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', errorCode: 'claude_sdk_failed', timestamp: Date.now() };
        return;
      }
      yield { type: 'text', catId: 'opus', content: 'ok', timestamp: Date.now() };
      if (compactNext) {
        compactNext = false;
        // The CLI really compacted (compact_boundary), but no PreCompact
        // observation was recorded for this invocation.
        yield {
          type: 'provider_signal',
          catId: 'opus',
          content: JSON.stringify({ type: 'compact_boundary', catId: 'opus' }),
          contextCompaction: { eventSource: 'claude_compact_boundary' },
          metadata: { provider: 'anthropic', model: 'claude-opus-4-6', sessionId: RUNTIME },
          timestamp: Date.now(),
        };
      }
      yield { type: 'done', catId: 'opus', timestamp: Date.now() };
    },
  };
  const params = {
    catId: 'opus',
    service,
    prompt: 'next message',
    userId: 'owner',
    threadId: 'thread-standing',
    isLastCat: true,
    ownerAuthProvenance: 'strict',
    contextPromptFactory: async () => ({ prompt: 'turn body', promptMessageIds: [] }),
    memoryCueOpportunitySeeds: [{ kind: 'subject_seen', producer: 'entity_nudge', occurredAt: 1, payload: {} }],
  };
  return {
    pages,
    prompts,
    resumeNext() {
      nextEvidence = { kind: 'resumed', requestedRuntimeSessionId: RUNTIME, runtimeSessionId: RUNTIME };
    },
    freshNext(id) {
      nextEvidence = { kind: 'started', runtimeSessionId: id };
    },
    failNext() {
      failNextDelivery = true;
    },
    ledger,
    outputs,
    failOriginalPresentationOnce() {
      failOriginalReserve = true;
    },
    compactWithoutAttestationNext() {
      compactNext = true;
    },
    async turn() {
      const turnOutputs = [];
      try {
        for await (const message of invokeSingleCat(deps, params)) turnOutputs.push(message);
      } catch (error) {
        turnOutputs.push({ type: 'thrown', error: String(error) });
      }
      outputs.push(turnOutputs);
      return prompts.at(-1);
    },
  };
}

const directory = (prompt) => {
  const body = prompt.split('[事情目录]')[1]?.split('[/事情目录]')[0];
  assert.ok(body !== undefined, 'directory entry point must be present every turn');
  return body;
};
const directoryJson = (prompt) => {
  const line = directory(prompt)
    .split('\n')
    .find((candidate) => candidate.startsWith('{'));
  return line ? JSON.parse(line) : undefined;
};
const listedIds = (prompt) =>
  (directoryJson(prompt)?.groups ?? []).flatMap((group) =>
    group.items.map((item) => `${item.matterId}@${item.revision}`),
  );
const STAGING_BODY = /Standing surface fixture/;
const NOTEBOOK = /全家共用的记事本/;

describe('F296 standing surfaces: unchanged content is not repeated within one epoch', () => {
  test('hot turns keep the entry points and drop the unchanged bodies', async () => {
    const h = harness();
    const first = await h.turn();
    assert.match(first, STAGING_BODY, 'first (cold) turn carries the full staging layer');
    assert.deepEqual(listedIds(first).sort(), ['matter-a@1', 'matter-b@1']);

    h.resumeNext();
    const second = await h.turn();
    assert.doesNotMatch(second, STAGING_BODY, 'unchanged staging body is not re-sent in the same epoch');
    assert.match(second, NOTEBOOK, 'the shared-notebook line stays every turn');
    assert.match(directory(second), /这是全家共用的记事本/, 'directory opening line stays every turn');
    assert.match(directory(second), /cat_cafe_read_memory/, 'directory read-path line stays every turn');
    assert.deepEqual(listedIds(second), [], 'unchanged pages are not listed again');

    h.pages.set('matter-b', { title: 'Bravo page', revision: 2 });
    const third = await h.turn();
    assert.deepEqual(listedIds(third), ['matter-b@2'], 'only the changed page revision is presented');
    assert.doesNotMatch(third, STAGING_BODY);
  });

  test('a new epoch re-sends every body', async () => {
    const h = harness();
    await h.turn();
    h.resumeNext();
    await h.turn();
    h.freshNext('runtime-replacement');
    const rebuilt = await h.turn();
    assert.match(rebuilt, STAGING_BODY);
    assert.deepEqual(listedIds(rebuilt).sort(), ['matter-a@1', 'matter-b@1']);
  });

  test('a delivery that never reached the provider leaves the bodies owed', async () => {
    const h = harness();
    h.failNext();
    await h.turn();
    h.resumeNext();
    const retry = await h.turn();
    assert.match(retry, STAGING_BODY, 'undelivered staging must be presented again');
    assert.deepEqual(listedIds(retry).sort(), ['matter-a@1', 'matter-b@1']);
  });
});

describe('F296 standing surfaces: optional dedupe never strands a reservation or blocks a reply', () => {
  test('a partial reserve failure releases what it took and presents everything', async () => {
    const admitted = [];
    const released = [];
    let reserves = 0;
    const ledger = {
      async reserve(_presentation, _scope, prompt) {
        reserves += 1;
        if (reserves === 2) throw new Error('ledger_unavailable');
        const reservation = {
          address: { entryField: `e${reserves}` },
          token: `t${reserves}`,
          expiresAtMs: 0,
          ...prompt,
        };
        admitted.push(reservation.token);
        return { admitted: true, reservation };
      },
      async commit() {
        throw new Error('an uncertain decision must not commit');
      },
      async release(reservation) {
        released.push(reservation.token);
      },
    };
    const decision = await decideStandingSurfaces({
      ledger,
      scope: { scopeKey: 'scope', contextEpoch: 1 },
      hot: true,
      generationId: 'standing:inv:1',
      candidates: ['a', 'b', 'c'].map((key) => ({
        key,
        subjectKey: `standing:test:${key}`,
        version: 'v1',
        requested: 'pointer',
      })),
    });
    assert.equal(decision.omittedKeys.size, 0, 'an uncertain decision presents every body');
    assert.ok(admitted.length > 0);
    assert.deepEqual(released.sort(), admitted.sort(), 'every reservation taken is given back');
    await decision.confirm({ providerReceivedAt: Date.now(), providerAdapterId: 'claude:agent_sdk' });
  });

  test('a failed presentation build after the standing decision releases it (no stranded pending)', async () => {
    const h = harness();
    await h.turn();
    h.resumeNext();
    // matter-b@2 is admitted (reserved) on the failing turn; the original
    // presentation then fails to build, so no provider ever sees that prompt.
    h.pages.set('matter-b', { title: 'Bravo page', revision: 2 });
    h.failOriginalPresentationOnce();
    await h.turn();
    assert.ok(
      h.outputs.at(-1).some((message) => message.type === 'error' || message.type === 'thrown'),
      JSON.stringify(h.outputs.at(-1)),
    );
    const retry = await h.turn();
    assert.deepEqual(listedIds(retry), ['matter-b@2'], 'the undelivered revision is still owed');
    const after = await h.turn();
    assert.deepEqual(
      listedIds(after),
      [],
      'the retry reserved and committed it; a stranded pending reservation would make it repeat forever',
    );
  });

  test('standing commit and release errors never skip the original delivery handling or the reply', async () => {
    const original = { committed: 0, released: 0 };
    const h = harness({
      wrapLedger: (ledger) => ({
        reserve: (...args) => ledger.reserve(...args),
        async commit(reservation, receipt) {
          if (reservation.promptGenerationId.startsWith('standing:')) throw new Error('standing_commit_failed');
          original.committed += 1;
          return ledger.commit(reservation, receipt);
        },
        async release(reservation, reason) {
          if (reservation.promptGenerationId.startsWith('standing:')) throw new Error('standing_release_failed');
          original.released += 1;
          return ledger.release(reservation, reason);
        },
      }),
    });
    await h.turn();
    const replied = h.outputs.at(-1);
    assert.ok(
      replied.some((message) => message.type === 'text' && message.content === 'ok'),
      JSON.stringify(replied),
    );
    assert.ok(
      !replied.some((message) => message.type === 'error' || message.type === 'thrown'),
      JSON.stringify(replied),
    );
    assert.equal(original.committed, 1, 'the original presentation is still committed');
    h.resumeNext();
    h.failNext();
    await h.turn();
    assert.ok(!h.outputs.at(-1).some((message) => message.type === 'thrown'), JSON.stringify(h.outputs.at(-1)));
    assert.equal(original.released, 1, 'the original presentation is still released');
    const recovered = await h.turn();
    assert.match(recovered, /\[recall\] inv-3/, 'the original presentation was released and is presented again');
  });
});

test('without authoritative compaction hooks the agent_sdk carrier stays cold and repeats every body', async () => {
  const h = harness({ withoutCompactionHooks: true });
  await h.turn();
  h.resumeNext();
  const second = await h.turn();
  assert.match(second, STAGING_BODY);
  assert.deepEqual(listedIds(second).sort(), ['matter-a@1', 'matter-b@1']);
});

test('a real compaction the Host could not attest still makes the next turn cold', async () => {
  // The active session has no PreCompact observation for this invocation:
  // exactly what a failed observation write leaves behind.
  const sessionChainStore = new SessionChainStore();
  sessionChainStore.create({ cliSessionId: RUNTIME, threadId: 'thread-standing', catId: 'opus', userId: 'owner' });
  const h = harness({ sessionChainStore });
  await h.turn();
  h.resumeNext();
  await h.turn();
  h.compactWithoutAttestationNext();
  await h.turn();
  assert.ok(
    h.outputs
      .at(-1)
      .some((message) => message.type === 'error' && /authoritative_compaction/.test(message.error ?? '')),
    `the unattested boundary keeps its error: ${JSON.stringify(h.outputs.at(-1))}`,
  );
  const afterCompaction = await h.turn();
  assert.match(afterCompaction, STAGING_BODY, 'staging body is re-sent after an unattested compaction');
  assert.deepEqual(listedIds(afterCompaction).sort(), ['matter-a@1', 'matter-b@1']);
  const settledAgain = await h.turn();
  assert.doesNotMatch(settledAgain, STAGING_BODY, 'once re-delivered, the new epoch dedupes again');
});
