import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { invokeSingleCat } from '../../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { HostTurnLifecycleHooks } from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { createLifecycleSourceAuthorization } from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-source-authorization.js';
import { ContextEpochOwner } from '../../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { LifecycleHookRegistry } from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

for (const scenario of [
  'accepted',
  'local-tool-result',
  'revoked',
  'wrong-body',
  'no-transcript-grant',
  'ack-matching',
  'ack-prefixed',
  'ack-missing',
  'ack-wrong-generation',
  'ack-wrong-body',
]) {
  test(`provider lifecycle dispatch and receipts: ${scenario}`, async () => {
    const ownerUserId = 'owner';
    const threadStore = new ThreadStore();
    const thread = threadStore.create(ownerUserId, 'Lifecycle fixture');
    const messageStore = new MessageStore();
    const trigger = messageStore.append({
      from: { kind: 'user', userId: ownerUserId },
      content: 'Ordinary task',
      mentions: [],
      threadId: thread.id,
      timestamp: 100,
      userId: ownerUserId,
    });
    const registry = new LifecycleHookRegistry();
    const receipt = { hookId: 'hint', opaqueRef: 'hint:version-1' };
    const text = 'Lifecycle fragment from version 1';
    let current = true;
    let collects = 0;
    let probes = 0;
    const terminal = [];
    const received = [];
    registry.register(
      { pluginId: 'test.transcript', pluginInstanceId: 'transcript-instance' },
      [
        { type: 'lifecycle-hook', id: 'init', hook: 'turn.init', method: 'init' },
        { type: 'lifecycle-hook', id: 'ended', hook: 'turn.ended', method: 'ended' },
      ],
      async (_id, method, payload) => {
        if (method === 'ended') {
          terminal.push(payload.deliveredReceipts);
          return;
        }
        if (payload.turnSignals?.lifecycleValidation) {
          probes++;
          assert.deepEqual(payload.turnSignals.lifecycleValidation.fragments[0].opaqueRefs, [receipt.opaqueRef]);
        } else collects++;
        return current
          ? { fragments: [{ id: receipt.hookId, tier: 'hint', text, sourceRefs: ['record:v1'] }], receipts: [receipt] }
          : { fragments: [] };
      },
      new AbortController().signal,
    );
    const hooks = new HostTurnLifecycleHooks(
      registry,
      createLifecycleSourceAuthorization({
        ownerUserId,
        messageStore,
        threadStore,
        allowsTranscript: async () => scenario !== 'no-transcript-grant',
      }),
    );
    let launched = 0;
    const service = {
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
        launched++;
        if (scenario === 'revoked' && launched === 1) current = false;
        const explicit = scenario.startsWith('ack-');
        const carrierPrefix = scenario === 'ack-prefixed' ? 'Identity bytes\r\n\n' : undefined;
        const body = scenario === 'wrong-body' ? `Other provider request with ${text}` : (carrierPrefix ?? '') + prompt;
        let prepared;
        try {
          prepared = await options.beforeProviderLaunch({
            v: 1,
            ...(explicit ? { inputDeliveryEvidence: 'transport_ack' } : {}),
            message: { body, ...(carrierPrefix ? { carrierPrefix } : {}) },
            nativeInstructions: [],
            runtime: { provider: 'openai', carrier: 'exec_json' },
            tools: { finalSurface: 'unknown' },
            providerNativeVisibility: 'unknown',
          });
        } catch {
          yield { type: 'error', catId: 'codex', error: 'launch withheld', timestamp: 120 };
          return;
        }
        received.push(body);
        if (explicit && scenario !== 'ack-missing') {
          const request =
            scenario === 'ack-wrong-generation'
              ? { ...prepared, requestGenerationId: 'withheld-generation' }
              : prepared;
          await options.onProviderInputDelivered({
            request,
            body: scenario === 'ack-wrong-body' ? body + ' wrong bytes' : body,
            deliveryId: 'test-ack',
          });
        }
        if (scenario === 'local-tool-result')
          yield { type: 'tool_result', catId: 'codex', content: 'locally generated result', timestamp: 121 };
        else yield { type: 'text', catId: 'codex', content: 'continued safely', timestamp: 121 };
        yield { type: 'done', catId: 'codex', timestamp: 122 };
      },
    };
    const output = [];
    const deps = {
      registry: {
        create: async () => ({ invocationId: 'lifecycle-invocation', callbackToken: 'fixture-token' }),
        verify: async () => ({ ok: false }),
      },
      sessionManager: {
        get: async () => undefined,
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => process.cwd(),
      },
      threadStore,
      messageStore,
      turnLifecycleHooks: hooks,
      contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
      apiUrl: 'http://127.0.0.1:1',
    };
    for await (const message of invokeSingleCat(deps, {
      catId: 'codex',
      service,
      prompt: trigger.content,
      userId: ownerUserId,
      threadId: thread.id,
      ownerAuthProvenance: 'strict',
      invocationOrigin: 'interactive',
      routeTopology: 'serial',
      isLastCat: true,
      contextPromptFactory: async () => ({ prompt: trigger.content, promptMessageIds: [trigger.id] }),
      executionCausal: { triggerMessageId: trigger.id },
    }))
      output.push(message);

    await setImmediate();
    assert.equal(received.length, 1);
    assert.equal(
      output.some((message) => message.type === 'error'),
      false,
    );
    assert.equal(
      output.some(
        (message) =>
          message.content === (scenario === 'local-tool-result' ? 'locally generated result' : 'continued safely'),
      ),
      true,
    );
    if (scenario === 'no-transcript-grant') {
      assert.equal(collects, 0);
      assert.equal(probes, 0);
      assert.deepEqual(terminal, []);
    } else {
      assert.equal(collects, 1);
      assert.equal(probes, 1);
      assert.deepEqual(terminal, [['accepted', 'ack-matching', 'ack-prefixed'].includes(scenario) ? [receipt] : []]);
    }
    assert.equal(
      received[0].includes(text),
      scenario.startsWith('ack-') || ['accepted', 'local-tool-result', 'wrong-body'].includes(scenario),
    );
    assert.equal(launched, scenario === 'revoked' ? 2 : 1);
  });
}
