import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { promptGenerationId } from '../dist/domains/cats/services/agents/invocation/provider-presentation-delivery.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

const CODEX_EXEC = {
  provider: 'openai',
  carrier: 'exec_json',
  reportsRuntimeWindow: true,
  authoritativeUsage: true,
  usageTelemetry: 'available',
  nativeWindowControl: true,
  nativeCompressionControl: true,
  observesCompression: true,
  reason: 'fixture',
};

async function collect(iterable) {
  const messages = [];
  for await (const message of iterable) messages.push(message);
  return messages;
}

function makeDeps(overrides = {}) {
  return {
    registry: {
      create: async () => ({ invocationId: 'inv-f296', callbackToken: 'token-f296' }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    sessionManager: {
      get: async () => undefined,
      store: async () => {},
      delete: async () => {},
      resolveWorkingDirectory: () => '/tmp/test',
    },
    threadStore: null,
    apiUrl: 'http://127.0.0.1:3004',
    contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
    ...overrides,
  };
}

describe('F296 B0 provider-start handshake and delivery receipts', () => {
  it('fails before provider start when a requested Codex session has no cold rebuild path', async () => {
    let providerStarted = false;
    const service = {
      contextCapability: () => CODEX_EXEC,
      async *invoke() {
        providerStarted = true;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };
    const deps = makeDeps({
      sessionManager: {
        get: async () => 'unverified-runtime-session',
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
    });

    const messages = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'possibly-hot prompt',
        userId: 'owner-1',
        ownerAuthProvenance: 'unknown',
        threadId: 'thread-f296',
        invocationOrigin: 'interactive',
        routeTopology: 'serial',
        isLastCat: true,
      }),
    );
    assert.ok(
      messages.some(
        (message) =>
          message.type === 'error' && String(message.error).includes('context_continuity_cold_rebuild_unavailable'),
      ),
    );
    assert.equal(providerStarted, false);
  });
});

const scope = { userId: 'owner-1', catId: 'codex', threadId: 'thread-f296' };
const trigger = {
  id: 'owner-original',
  ...scope,
  from: { kind: 'user', userId: scope.userId },
  catId: null,
  content: 'Explain the decision.',
  mentions: [],
  timestamp: 1,
};

function hookFixture() {
  const registry = new LifecycleHookRegistry();
  const settlements = [];
  let sequence = 0;
  const controller = new AbortController();
  registry.register(
    { pluginId: 'fixture.lifecycle', pluginInstanceId: 'fixture.lifecycle:instance' },
    [{ type: 'lifecycle-hook', hook: 'turn.init', id: 'opening', method: 'fixture.open', providerPresentation: true }],
    async (_instanceId, _method, payload) => {
      if (payload.phase === 'settle_presentation') {
        settlements.push(payload);
        return { settledRefs: payload.deliveredRefs };
      }
      const { attemptRef } = payload.presentation;
      const opaqueRef = 'opening-' + ++sequence;
      const validFrom = Date.now();
      const expiresAt = validFrom + 10_000;
      const asOf = { kind: 'as_of', value: validFrom };
      return {
        fragments: [],
        presentationPlan: {
          attemptRef,
          omitted: [],
          offers: [
            {
              opaqueRef,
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
                segments: { pointer: '[' + opaqueRef + ']' },
                admission: {
                  opportunityId: opaqueRef,
                  opportunityKind: 'recall',
                  producerOwner: 'fixture.lifecycle',
                  consumerScope: {
                    kind: 'invocation',
                    ownerUserId: payload.ownerUserId,
                    threadId: payload.threadId,
                    invocationId: payload.invocationId,
                  },
                  entryVersion: 'fixture-v1',
                  subjectKey: opaqueRef,
                  asOf,
                  sourceRefs: [trigger.id],
                  eligibleSurfaces: ['dynamic_context', 'pointer'],
                  presentationPolicyRef: 'fixture',
                  tokenBudget: 40,
                  dedupeKey: opaqueRef,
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
    controller.signal,
  );
  return { settlements, turnLifecycleHooks: new HostTurnLifecycleHooks(registry, () => true) };
}

const providerPrepared = (body) => ({
  v: 1,
  message: { body },
  nativeInstructions: [],
  runtime: { provider: 'openai', carrier: 'exec_json' },
  tools: { finalSurface: 'unknown' },
  providerNativeVisibility: 'unsupported',
});

for (const retry of ['none', 'stale-session', 'transient-cli']) {
  it('settles only the accepted provider request after ' + retry, async () => {
    const { settlements, turnLifecycleHooks } = hookFixture();
    const submitted = [];
    const deps = makeDeps({
      turnLifecycleHooks,
      messageStore: { getById: async (id) => (id === trigger.id ? trigger : null) },
    });
    if (retry === 'stale-session') deps.sessionManager.get = async () => 'stale-runtime-session';
    const service = {
      contextCapability: () => CODEX_EXEC,
      async *invoke(prompt, options) {
        submitted.push(prompt);
        await options.beforeProviderLaunch(providerPrepared(prompt));
        assert.equal(settlements.length, 0);
        if (submitted.length === 1 && retry !== 'none') {
          yield {
            type: 'error',
            catId: 'codex',
            error:
              retry === 'stale-session'
                ? 'No conversation found with session ID: stale-runtime-session'
                : 'Codex CLI: CLI 异常退出 (code: 1, signal: none)',
            timestamp: Date.now(),
          };
        } else {
          yield { type: 'text', catId: 'codex', content: 'delivered', timestamp: Date.now() };
          assert.equal(settlements.length, 1);
        }
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };
    let rebuilds = 0;
    const messages = await collect(
      invokeSingleCat(deps, {
        ...scope,
        service,
        prompt: 'base prompt',
        ownerAuthProvenance: 'strict',
        executionCausal: { triggerMessageId: trigger.id },
        rebuildPromptAfterSessionSeal: async () => 'cold rebuild ' + ++rebuilds,
        invocationOrigin: 'interactive',
        routeTopology: 'serial',
        isLastCat: true,
      }),
    );
    const expectedCount = retry === 'none' ? 1 : 2;
    assert.equal(submitted.length, expectedCount, JSON.stringify(messages.filter(({ type }) => type === 'error')));
    assert.match(submitted[0], /\[opening-1\]/);
    if (expectedCount === 2) {
      assert.match(submitted[1], /\[opening-2\]/);
      assert.doesNotMatch(submitted[1], /\[opening-1\]/);
    }
    assert.equal(settlements.length, 1);
    assert.deepEqual(settlements[0].deliveredRefs, ['opening-' + expectedCount]);
    assert.equal(settlements[0].delivery.generationId, promptGenerationId(submitted.at(-1)));
    const handshakeIndex = messages.findIndex(({ content }) => content?.includes('"type":"context_continuity"'));
    const resultIndex = messages.findIndex(({ type, content }) => type === 'text' && content === 'delivered');
    assert.ok(handshakeIndex >= 0 && resultIndex > handshakeIndex);
    if (retry === 'stale-session') assert.equal(rebuilds, 2);
  });
}
