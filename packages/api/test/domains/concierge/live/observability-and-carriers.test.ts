import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { CodexLiveStartupCancelledError } from '../../../../src/domains/cats/services/agents/providers/CodexLiveRunPort.js';
import { CodexActiveWriterRecoveryError } from '../../../../src/domains/cats/services/runtime-session/CodexSessionReplacementProvenance.js';
import { MessageStore } from '../../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { safeParseExtra } from '../../../../src/domains/cats/services/stores/redis/redis-message-parsers.js';
import { type LiveCarrierOperationLease } from '../../../../src/domains/concierge/live/LiveCarrierOperationGate.js';
import { LiveCompanionSessions } from '../../../../src/domains/concierge/live/LiveCompanionSessions.js';
import { LiveResponseTrace } from '../../../../src/domains/concierge/live/live-response-trace.js';
import { COMPANION_ARCHIVE_CONTRACTS } from '../../../../src/domains/plugin/desktop-window-runtime/published-companion-v2.js';
import { LocalTraceExporter } from '../../../../src/infrastructure/telemetry/local-trace-exporter.js';
import { LocalTraceStore } from '../../../../src/infrastructure/telemetry/local-trace-store.js';
import { RedactingSpanProcessor } from '../../../../src/infrastructure/telemetry/redactor.js';
import {
  assertDeliveredLiveSource as delivered,
  createCanonicalLiveSourceFixture as fixture_3,
  assertPendingLiveSource as pending,
} from '../../../helpers/1398-live-source-fixture.mjs';
import { modernCompanionInstallFixture as fixture } from '../../../helpers/f317-companion-install-fixture.js';

describe('trace-export', () => {
  test('Live observation points reach the existing redacted F153 store before call end, without the per-span event cap', async () => {
    const store = new LocalTraceStore({ maxSpans: 256 });
    const noop = { onStart() {}, onEnd() {}, shutdown: async () => {}, forceFlush: async () => {} };
    const provider = new NodeTracerProvider({
      spanProcessors: [new RedactingSpanProcessor(noop), new SimpleSpanProcessor(new LocalTraceExporter(store))],
    });
    const tracer = provider.getTracer('isolated-live-observation-test');
    const t = new LiveResponseTrace(
      { userId: 'private-owner', threadId: 'private-home', catId: 'codex61-sol', callId: 'private-call' },
      (attributes) => tracer.startSpan('test.live_response', { attributes }),
    );
    try {
      for (let index = 0; index < 140; index++)
        t.mark('native_accepted', {
          nativeTurnId: `private-turn-${index}`,
          sourceRefs: ['thread:private-home#private-message'],
        });
      const spans = store.query({ limit: 200 });
      assert.equal(spans.length, 140, 'points export while the call is active, with no 128-event truncation');
      const event = spans[0].events[0];
      assert.equal(event.name, 'live.native_accepted');
      assert.equal(spans[0].attributes['live.clock_domain'], 'unix_epoch_ms');
      assert.notEqual(spans[0].attributes.callId, 'private-call');
      assert.notEqual(event.attributes?.nativeTurnId, 'private-turn-139');
      assert.ok(
        !JSON.stringify(spans).includes('private-message'),
        'source reference arrays receive the same identifier redaction',
      );
    } finally {
      t.close();
      await provider.shutdown();
    }
  });
});

describe('tail-archive-install', () => {
  test('live-tail archive keeps beta.24 through production installation and serves the verified renderer', async (t) => {
    const f = await fixture(t, '0.1.0-alpha.20');
    assert.equal((await f.launch.request!({ kind: 'settings.read' })).kind, 'settings');
    assert.equal(f.closes(), 0);
    assert.equal((await f.messages.getById(f.saved.id))?.content, 'preserved');
    assert.equal(f.config.dutyCatProfileId, 'composition-selected');
    if (f.actualArchive) {
      const response = await fetch(new URL('recent-bubble.mjs', f.launch.url));
      assert.equal(response.status, 200);
      const source = await response.text();
      assert.equal(
        createHash('sha256').update(source).digest('hex'),
        '3143d2f918e5dfeb79791dc67c7d9614385bc17069dc5cf6573c1b407321aa3e',
      );
      assert.match(source, /Array\.from/);
      assert.match(source, /reverse\(\)/);
      const pkg = (await f.runtime.inventoryStore.snapshot()).packages.find(
        (row) => row.pluginId === 'official.companion' && row.version === '0.1.0-alpha.20',
      );
      assert.equal(
        pkg?.packageDigest,
        COMPANION_ARCHIVE_CONTRACTS.find((row) => row.version === '0.1.0-alpha.20')?.packageDigest,
      );
    }
  });

  test('a changed live-tail archive is rejected by the production installer before window admission', async (t) => {
    await assert.rejects(
      fixture(t, '0.1.0-alpha.20', (original) => {
        const changed = Buffer.from(original);
        changed[changed.length - 1] ^= 1;
        return changed;
      }),
      /digest|integrity/i,
    );
  });
});

describe('return-carriers', () => {
  const carrier = {
    callId: 'call',
    nativeThreadId: 'root',
    realtimeSessionId: 'rtc',
    nativeItemId: 'item',
    nativeTurnId: 'turn',
    modality: 'result',
    role: 'assistant',
  };
  const projection = { presentationEligibility: 'deferred', requestRefs: ['thread:home#owner'] };
  const parsed = (value: unknown) =>
    safeParseExtra(JSON.stringify({ liveCompanion: { ...carrier, returnProjection: value } }))?.liveCompanion;

  test('only bounded strict return qualification survives; invalid metadata does not discard the original carrier', () => {
    for (const value of [
      null,
      { ...projection, presentationEligibility: 'visible' },
      { ...projection, requestRefs: 'message' },
      { ...projection, requestRefs: Array(33).fill('ref') },
      { ...projection, requestRefs: ['x'.repeat(513)] },
      { ...projection, requestRefs: ['unsafe\nref'] },
      { ...projection, reminderForMessageIds: ['bad\u0085ref'] },
      { ...projection, authority: 'forged' },
    ]) {
      const read = parsed(value);
      assert.equal(read?.modality, 'result');
      assert.equal(read?.modality === 'result' && read.returnProjection, undefined);
    }
    const valid = { ...projection, requestRefs: Array(32).fill('x'.repeat(512)), reminderForMessageIds: ['result'] };
    const read = parsed(valid);
    assert.deepEqual(read?.modality === 'result' && read.returnProjection, valid);
  });

  test('only complete strict Live notice facts use the context briefing payload carrier', () => {
    const fact = {
      kind: 'live_result_notice',
      phase: 'deferred',
      resultMessageId: 'result',
      requestRefs: ['thread:home#owner'],
    };
    const parse = (payload: unknown, systemKind = 'context_briefing') =>
      safeParseExtra(JSON.stringify({ systemKind, systemInfo: { v: 1, payload } }));
    assert.deepEqual(parse(fact)?.systemInfo?.payload, fact);
    assert.deepEqual(
      parse({ ...fact, phase: 'reminder_committed', requestRefs: [], reminderMessageId: 'reminder' })?.systemInfo
        ?.payload.phase,
      'reminder_committed',
    );
    for (const payload of [
      { ...fact, phase: 'speech_sent' },
      { ...fact, requestRefs: [] },
      { ...fact, phase: 'reminder_committed' },
      { ...fact, resultMessageId: 'bad\u0000id' },
      { ...fact, requestRefs: Array(33).fill('ref') },
      { ...fact, rootAuthority: 'forged' },
    ])
      assert.equal(parse(payload)?.systemInfo, undefined);
    assert.equal(parse(fact, 'a2a_routing')?.systemInfo, undefined);
  });
});

describe('read-witness', () => {
  // C7: body delivery attaches to the admitted exact response; it never creates
  // a second read owner or completes business work. Old read-proof append-only
  // assertions belonged to the retired Message-custody writer.
  test('anchor and sparse queries do not acquire pending work; full delivery is exact and replay-safe', async (t) => {
    const f = await fixture_3({ requested: 'continue_current', boundParentInvocationId: 'live-parent' });
    t.after(f.close);
    const headers = { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken };
    for (const query of ['', '?responseMode=full&keyword=body']) {
      const read = await f.app.inject({ method: 'GET', url: '/api/callbacks/thread-context' + query, headers });
      assert.equal(read.statusCode, 200, read.body);
      await pending(f);
    }
    const full = await f.read();
    assert.equal(full.statusCode, 200, full.body);
    assert.ok(full.json().messages.some((m) => m.id === f.message.id && m.content === f.message.content));
    await delivered(f);
    const first = structuredClone(f.store.getById(f.message.id).lifecycle.dispatchRefs);
    for (let i = 0; i < 3; i++) assert.equal((await f.read()).statusCode, 200);
    assert.deepEqual(f.store.getById(f.message.id).lifecycle.dispatchRefs, first);
    assert.equal(f.store.getByThread('home', 30, 'owner').filter((m) => m.lifecycle?.kind === 'response').length, 1);
    assert.equal(f.store.getById(f.response.id).lifecycle.status, 'processing');
  });

  for (const change of [
    { invocationId: 'other-child' },
    { userId: 'other-owner' },
    { threadId: 'other-thread' },
    { catId: 'kimi' },
  ])
    test('returned execution identity cannot authorize body delivery: ' + JSON.stringify(change), async (t) => {
      const f = await fixture_3({ requested: 'continue_current', boundParentInvocationId: 'live-parent' });
      t.after(f.close);
      const original = f.turns.get.bind(f.turns);
      f.turns.get = (id) => {
        const turn = original(id);
        return turn ? { ...turn, ...change } : null;
      };
      const read = await f.read();
      assert.equal(read.statusCode, 409, read.body);
      await pending(f);
      assert.deepEqual(f.store.getById(f.response.id).lifecycle.inputMessageIds, []);
    });

  test('an admitted full-body read drains through closing; later reads cannot acquire or settle any source', async (t) => {
    const f = await fixture_3({ requested: 'continue_current', boundParentInvocationId: 'live-parent' });
    t.after(f.close);
    const commit = f.store.commitLifecycleAppendAdmission.bind(f.store);
    let entered, release;
    const started = new Promise((r) => {
      entered = r;
    });
    const barrier = new Promise((r) => {
      release = r;
    });
    f.store.commitLifecycleAppendAdmission = async (input) => {
      entered();
      await barrier;
      return commit(input);
    };
    const accepted = f.read().then((r) => r);
    await started;
    f.gate.close();
    let drained = false;
    const closing = f.gate.drain().then(() => {
      drained = true;
    });
    try {
      assert.equal((await f.read()).statusCode, 409);
      assert.equal(drained, false);
    } finally {
      release();
    }
    assert.equal((await accepted).statusCode, 200);
    await closing;
    await delivered(f);
    assert.equal((await f.read()).statusCode, 409);
    assert.equal(f.store.getById(f.response.id).lifecycle.status, 'processing');
  });
});

describe('carrier-witness', () => {
  for (const termination of ['stop', 'fail'])
    test(`the Live ${termination} fence drains only a claimed, native-bound active Host invocation`, async () => {
      const sessions = new LiveCompanionSessions();
      const query = { invocationId: 'invocation', threadId: 'home', catId: 'codex-astra' };
      assert.equal(await sessions.isActiveCarrier(query), false);
      const call = await sessions.prepare({
        binding: { userId: 'owner', threadId: 'home', catId: createCatId('codex-astra'), callId: 'call' },
        messageStore: new MessageStore(),
        mcpDistDir: resolve('../mcp-server/dist'),
        allowedDirectories: [resolve('../../docs')],
        verifyNativeBinding: async () => true,
        publish() {},
      });
      try {
        await sessions.claim(call.id, 'owner', 'home', ['codex-astra']);
        await call.configure({
          CAT_CAFE_API_URL: 'http://localhost:3012',
          CAT_CAFE_USER_ID: 'owner',
          CAT_CAFE_THREAD_ID: 'home',
          CAT_CAFE_CAT_ID: 'codex-astra',
          CAT_CAFE_INVOCATION_ID: 'invocation',
          CAT_CAFE_CALLBACK_TOKEN: 'secret',
        });
        assert.equal(
          await sessions.isActiveCarrier(query),
          false,
          'prepared credentials alone do not establish a native binding',
        );
        await call.ready('native', { request: async () => ({}), submitText: async () => 'unused' });
        assert.equal(await sessions.isActiveCarrier(query), true);
        for (const patch of [{ invocationId: 'foreign' }, { threadId: 'foreign' }, { catId: 'foreign' }])
          assert.equal(await sessions.isActiveCarrier({ ...query, ...patch }), false);
        assert.equal(
          await new LiveCompanionSessions().isActiveCarrier(query),
          false,
          'a restart cannot infer authority from history',
        );
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let admittedLease: LiveCarrierOperationLease | undefined;
        const pending = sessions.withCarrierOperation(query, async (lease) => {
          admittedLease = lease;
          assert.equal(lease.matches(query), true);
          for (const patch of [{ invocationId: 'foreign' }, { threadId: 'foreign' }, { catId: 'foreign' }])
            assert.equal(lease.matches({ ...query, ...patch }), false);
          entered();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return 'durable receipt';
        });
        await started;
        const stopped = termination === 'stop' ? call.stop() : call.fail(new Error('fixture lease expired'));
        assert.equal(admittedLease?.matches(query), true, 'accepted operation retains exact scope while draining');
        assert.equal(await sessions.isActiveCarrier(query), false, 'stop revokes synchronously, before cleanup waits');
        await assert.rejects(
          sessions.withCarrierOperation(query, async () => 'late'),
          /unavailable|closing/,
        );
        let terminal = false;
        void call.finished.then(
          () => {
            terminal = true;
          },
          () => {
            terminal = true;
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        const terminalBeforeReceipt = terminal;
        release();
        assert.equal(await pending, 'durable receipt');
        assert.equal(admittedLease?.matches(query), false, 'a completed operation cannot lend its admission proof');
        await stopped;
        assert.equal(terminalBeforeReceipt, false, 'carrier terminal must wait for the accepted source operation');
      } finally {
        await sessions.close();
      }
    });
});

describe('response-trace', () => {
  test('reasoning, tools and draft deltas never become outward, visible or audible observations', () => {
    const events: string[] = [];
    const t = new LiveResponseTrace({ userId: 'owner', threadId: 'home', catId: 'cat', callId: 'call' }, () => ({
      addEvent(name) {
        events.push(name);
        return this;
      },
      end() {},
    }));
    t.protocol({ method: 'item/reasoning/textDelta', params: { delta: 'thinking' } });
    t.protocol({ method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'draft', delta: 'draft' } });
    t.mark('speech_submitted');
    assert.deepEqual(events, ['live.provider_text_delta', 'live.speech_submitted']);
    t.playback({
      stage: 'first_audio_output',
      callId: 'foreign',
      eventId: 'e',
      observedAt: Date.now(),
      turnId: 'voice',
    });
    t.playback({ stage: 'first_audio_output', callId: 'call', eventId: 'old', observedAt: 1, turnId: 'voice' });
    const output = {
      stage: 'first_audio_output' as const,
      callId: 'call',
      eventId: 'now',
      observedAt: Date.now(),
      turnId: 'voice',
    };
    t.playback(output);
    t.playback(output);
    t.close();
    t.playback({ ...output, eventId: 'after-stop' });
    assert.deepEqual(events, ['live.provider_text_delta', 'live.speech_submitted', 'live.first_audio_output']);
  });

  test('child tool rejection is recorded separately and actual first child text is observed once per child turn', () => {
    const events: string[] = [];
    const t = new LiveResponseTrace({ userId: 'owner', threadId: 'home', catId: 'cat', callId: 'call' }, () => ({
      addEvent(name) {
        events.push(name);
        return this;
      },
      end() {},
    }));
    const child = {
      v: 1 as const,
      kind: 'subexecution' as const,
      id: 'e',
      stage: 'message' as const,
      rootExecutionId: 'root',
      rootTurnId: 'root-turn',
      parentExecutionId: 'root',
      parentTurnId: 'root-turn',
      subexecutionId: 'child',
      agentPath: '/root/reader',
      depth: 1,
      occurredAt: Date.now(),
      turnId: 'child-turn',
      messagePhase: 'unknown' as const,
      content: 'native_turn_admission_unavailable',
    };
    assert.equal(typeof t.child, 'function', 'the child adapter must distinguish a rejection from outward text');
    t.child({ ...child, id: 'subexecution:codex:tool-failed:trusted-coordinates' }, 'denial');
    t.child({ ...child, id: 'a', messagePhase: 'final_answer', content: 'Actual comparison' }, 'answer');
    t.child({ ...child, id: 'b', messagePhase: 'final_answer', content: 'More actual text' }, 'more');
    assert.deepEqual(events, ['live.child_tool_failed', 'live.child_first_output']);
    t.close();
  });

  test('Host preload submission keeps its own clock and client identity, distinct from API receipt and durable acceptance', () => {
    const events: Array<{ name: string; at?: number; client?: unknown }> = [];
    const t = new LiveResponseTrace({ userId: 'owner', threadId: 'home', catId: 'cat', callId: 'call' }, () => ({
      addEvent(name, attrs, at) {
        events.push({ name, at: at instanceof Date ? at.getTime() : undefined, client: attrs?.clientMessageId });
        return this;
      },
      end() {},
    }));
    const submittedAt = Date.now() - 100;
    const submission = {
      stage: 'client_text_sent' as const,
      observedAt: submittedAt,
      clientMessageId: 'client-request',
    };
    t.textSubmission(submission);
    t.textSubmission(submission);
    t.mark('typed_received', { clientMessageId: 'client-request' });
    t.mark('persistent_accept', { clientMessageId: 'client-request', messageId: 'durable-message' });
    t.textSubmission({ ...submission, clientMessageId: 'old', observedAt: 1 });
    assert.deepEqual(
      events.map((event) => event.name),
      ['live.client_text_sent', 'live.typed_received', 'live.persistent_accept'],
    );
    assert.equal(events[0].at, submittedAt);
    assert.ok(events[1].at! > events[0].at!);
    assert.ok(events.every((event) => event.client === 'client-request'));
    t.close();
  });
});

describe('terminal-status', () => {
  test('native writer refusal remains readable without a carrier; retry and late old completion cannot replace the new call', async () => {
    const sessions = new LiveCompanionSessions();
    const messages = new MessageStore();
    const original = messages.append({
      userId: 'owner',
      threadId: 'home',
      from: { kind: 'user', userId: 'owner' },
      content: 'ordinary turn',
      mentions: [],
      timestamp: 1,
    });
    const options = {
      binding: { userId: 'owner', threadId: 'home', catId: createCatId('codex-astra'), callId: randomUUID() },
      messageStore: messages,
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [],
      verifyNativeBinding: async () => true,
      publish() {},
    };
    const old = await sessions.prepare(options);
    const error = new CodexActiveWriterRecoveryError('private provider detail', {
      previousNativeThreadId: 'private-session',
      detectedAt: 1,
      diagnostics: {
        observedAt: 1,
        classification: 'external_or_unknown',
        confidence: 'low',
        localHostLease: { state: 'not_observed', source: 'carrier_affinity' },
        nativeThread: { readOutcome: 'failed', threadId: 'private-session', status: 'unknown' },
        writerClientIdentity: 'unavailable',
      },
    });
    await old.fail(error);
    await assert.rejects(old.finished, /private provider/);
    await Promise.resolve();
    assert.equal(sessions.get(old.id, 'owner'), undefined);
    assert.equal(sessions.readStatus(old.id, 'owner')?.failureCode, 'native_session_conflict');
    assert.equal(sessions.readStatus(old.id, 'foreign'), undefined);
    assert.equal(await sessions.observeCall('owner'), null);
    const next = await sessions.prepare({ ...options, binding: { ...options.binding, callId: randomUUID() } });
    try {
      await old.fail(new Error('late cleanup'));
      assert.equal(sessions.get(next.id, 'owner'), next);
      assert.equal(next.status().state, 'preparing');
      assert.deepEqual(
        (await messages.getByThread('home', 32, 'owner')).map((row) => row.id),
        [original.id],
      );
      await assert.rejects(
        old.ready('late-native', { request: async () => ({}), submitText: async () => 'late' }),
        /unavailable|ended/,
      );
      assert.equal(sessions.readStatus(old.id, 'owner')?.failureCode, 'native_session_conflict');
    } finally {
      await next.stop();
    }
  });

  test('late native readiness after Host Stop preserves the original startup cancellation', async () => {
    const sessions = new LiveCompanionSessions();
    let verifications = 0;
    const call = await sessions.prepare({
      binding: { userId: 'owner', threadId: 'home', catId: createCatId('codex-astra'), callId: randomUUID() },
      messageStore: new MessageStore(),
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [],
      verifyNativeBinding: async () => {
        verifications++;
        return true;
      },
      publish() {},
    });
    await call.stop();
    const reason = call.startupSignal.reason;
    assert.ok(reason instanceof CodexLiveStartupCancelledError);
    await assert.rejects(
      call.ready('late-native', { request: async () => ({}), submitText: async () => 'late' }),
      (error) => error === reason,
    );
    assert.equal(verifications, 0, 'a stopped call cannot reverify or acquire another native binding');
    assert.equal(call.status().state, 'closed');
    assert.equal(sessions.get(call.id, 'owner'), undefined);
  });
});
