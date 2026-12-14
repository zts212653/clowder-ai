/** F215 recovery through the Host invocation and routing path. */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// Minimal routeSerial deps (mirrors f046-b5-runtime-regression-seed.test.js pattern)
function createMalformedRelayDeps(services) {
  let counter = 0;
  return {
    services,
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: `inv-${++counter}`, callbackToken: `tok-${counter}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    },
    messageStore: {
      append: async () => ({
        id: `msg-${counter}`,
        userId: '',
        catId: null,
        content: '',
        mentions: [],
        timestamp: 0,
      }),
      getById: () => null,
      getRecent: () => [],
      getMentionsFor: () => [],
      getBefore: () => [],
      getByThread: () => [],
      getByThreadAfter: () => [],
      getByThreadBefore: () => [],
    },
  };
}

// Service that emits the malformed_toolcall_relay_46 signal + error (simulates
// invokeSingleCat AC-C3 output when all retries are exhausted)
function createMalformedOpusService(catId) {
  return {
    async *invoke(_prompt, _opts) {
      // Simulate invocation_created first so ownInvocationId is set
      yield {
        type: 'system_info',
        catId,
        content: JSON.stringify({ type: 'invocation_created', invocationId: 'inv-malformed-48' }),
        timestamp: Date.now(),
      };
      yield {
        type: 'text',
        catId,
        content: '🙀 Opus 4.8 炸毛了；Ragdoll Opus 4.6 已经来接班。',
        timestamp: Date.now(),
      };
      // Server-owned relay signal (AC-C3)
      yield {
        type: 'system_info',
        catId,
        content: JSON.stringify({
          type: 'malformed_toolcall_relay_46',
          card: '🙀 Opus 4.8 炸毛了',
          invocationId: 'inv-malformed-48',
        }),
        timestamp: Date.now(),
      };
      // The suppressed error (AC-C3: route-serial should swallow this)
      yield {
        type: 'error',
        catId,
        error: 'malformed_toolcall: Opus 4.8 炸毛，fresh-context 重试仍失败。请重试，系统将用 Opus 4.6 接班（AC-D1）',
        timestamp: Date.now(),
      };
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };
}

function createLifecycleRelayOptions(commits) {
  return {
    ownerAuthProvenance: 'unknown',
    parentInvocationId: 'parent-malformed-48',
    onLifecycleInvocationStarted: async (input) => ({
      responseMessageId: 'response-malformed-48',
      priorFrontierMessageId: null,
      activeRun: {
        threadId: input.threadId,
        targetId: input.catId,
        invocationId: input.invocationId,
        responseMessageId: 'response-malformed-48',
        inputEntryIds: [],
        inputMessageIds: [],
        privateInputEntryIds: [],
        startedAt: input.startedAt,
      },
    }),
    commitCompletedA2AWake: async (input) => {
      commits.push(input);
      return {
        ...input.message,
        id: input.responseMessageId,
        threadId: input.threadId,
        lifecycle: {
          kind: 'response',
          orderKey: `${input.terminal.completedAt}:${input.responseMessageId}`,
          from: { kind: 'agent', catId: input.callerCatId },
          invocationId: input.invocationId,
          targetId: input.callerCatId,
          inputEntryIds: [],
          inputMessageIds: [],
          status: 'completed',
          startedAt: input.message.timestamp,
          completedAt: input.terminal.completedAt,
          dispatchRefs: input.targetCats.map((targetId) => ({ targetId, phase: 'assigned' })),
        },
      };
    },
  };
}

describe('F215 AC-C3: route-serial malformed relay uses the completed-response wake', () => {
  test('publishes opus-4.6 as durable follow-up and never invokes it inline', async () => {
    const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');

    const opus48CatId = 'opus48';
    const relay46Calls = [];
    const deps = createMalformedRelayDeps({
      [opus48CatId]: createMalformedOpusService(opus48CatId),
      opus: {
        async *invoke() {
          relay46Calls.push(true);
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        },
      },
    });

    const commits = [];
    const allMsgs = [];
    for await (const msg of routeSerial(
      deps,
      [opus48CatId],
      'complete my task',
      'user-test',
      'thread-relay-test',
      createLifecycleRelayOptions(commits),
    )) {
      allMsgs.push(msg);
    }

    assert.equal(relay46Calls.length, 0, 'the current route must never execute the relay inline');
    assert.equal(commits.length, 1, 'the completed recovery card must publish one durable wake');
    assert.deepEqual(commits[0].targetCats, ['opus']);
    assert.deepEqual(commits[0].message.mentions, ['opus']);
    assert.match(commits[0].message.content, /Opus 4\.6 已经来接班/);
    const malformedErrors = allMsgs.filter(
      (m) => m.type === 'error' && typeof m.error === 'string' && m.error.startsWith('malformed_toolcall:'),
    );
    assert.equal(malformedErrors.length, 0, 'malformed_toolcall error must be suppressed by relay');
    const leakedRouteSignals = allMsgs.filter((m) => {
      try {
        return m.type === 'system_info' && JSON.parse(m.content ?? '{}').type === 'malformed_toolcall_relay_46';
      } catch {
        return false;
      }
    });
    assert.equal(leakedRouteSignals.length, 0, 'malformed_toolcall_relay_46 routing signal must not leak to user');
  });

  test('keeps the honest partial-output notice when opus-4.6 is unavailable', async () => {
    const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');

    const opus48CatId = 'opus48';
    const deps = createMalformedRelayDeps({
      [opus48CatId]: createMalformedOpusService(opus48CatId),
    });

    const allMsgs = [];
    for await (const msg of routeSerial(deps, [opus48CatId], 'complete my task', 'user-test', 'thread-no-relay', {})) {
      allMsgs.push(msg);
    }

    const notices = allMsgs.filter(
      (m) => m.type === 'text' && typeof m.content === 'string' && m.content.includes('最后一步没完成'),
    );
    assert.equal(notices.length, 1, 'partial output must end with one honest user-visible recovery notice');
    const malformedErrors = allMsgs.filter(
      (m) => m.type === 'error' && typeof m.error === 'string' && m.error.startsWith('malformed_toolcall:'),
    );
    assert.equal(malformedErrors.length, 0, 'the raw malformed error must not contradict the partial-output notice');
  });
});

// ── BLOCKING 3: invokeSingleCat end-to-end (真实链，不是 mock routeSerial) ──
// Verifies the full invokeSingleCat chain: service emits malformed signals → invokeSingleCat
// suppresses the detection signal (BLOCKING 2 fix) → seals → retries → emits relay_46 signal
// + user-visible text card (BLOCKING 1 fix) → no "请重新发送请求" (BLOCKING 4 fix).
//
// We mock the AgentService at the service boundary (same level as ClaudeAgentService output)
// so both the initial attempt and the fresh-context retry produce the malformed signal/error pair.
// This tests invokeSingleCat's suppression and relay logic directly, independent of routeSerial.

describe('F215 BLOCKING-3: invokeSingleCat E2E — malformed service → suppress → retry → relay signal', () => {
  test('malformed service x2 → relay signal emitted, malformed_toolcall_detected NOT leaked', async () => {
    const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');

    // Mock service that produces what ClaudeAgentService emits on a form-A malformed invocation:
    // 1. system_info (malformed_toolcall_detected) — emitted by ClaudeAgentService on detection
    // 2. error (malformed_toolcall: ...) — the typed error triggering the retry in invokeSingleCat
    // 3. done — end of iteration
    // Both the first call and the retry produce this output so all maxAttempts exhaust.
    const malformedService = {
      async *invoke(_prompt, _opts) {
        yield {
          type: 'system_info',
          catId: 'opus48',
          content: JSON.stringify({ type: 'malformed_toolcall_detected', sessionId: 'ses-e2e' }),
          timestamp: Date.now(),
        };
        yield {
          type: 'error',
          catId: 'opus48',
          error: 'malformed_toolcall: Opus 炸毛了——thinking-only 输出，无 tool_use / text block',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'opus48', timestamp: Date.now() };
      },
    };

    // Minimal deps: no sessionSealer/sessionChainStore (seal is best-effort, skip for unit test)
    let regCounter = 0;
    const deps = {
      registry: {
        create: async () => ({ invocationId: `inv-e2e-${++regCounter}`, callbackToken: `tok-${regCounter}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    };

    const msgs = [];
    for await (const msg of invokeSingleCat(deps, {
      catId: 'opus48',
      service: malformedService,
      prompt: 'test e2e malformed chain',
      userId: 'user-e2e',
      threadId: 'thread-e2e',
      isLastCat: true,
    })) {
      msgs.push(msg);
    }

    // Key assertion 1: relay signal emitted (proves invokeSingleCat seal→retry→exhausted chain ran)
    const relaySignal = msgs.find((m) => {
      try {
        return m.type === 'system_info' && JSON.parse(m.content ?? '{}').type === 'malformed_toolcall_relay_46';
      } catch {
        return false;
      }
    });
    assert.ok(
      relaySignal,
      `Expected malformed_toolcall_relay_46 signal. Got: ${msgs.map((m) => `${m.type}:${m.content ?? m.error ?? ''}`).join(', ')}`,
    );

    // Key assertion 2: user-visible relay card (text type) emitted before signal (BLOCKING 1 fix)
    const relayCardText = msgs.find(
      (m) => m.type === 'text' && typeof m.content === 'string' && m.content.includes('Opus 4.8 炸毛了'),
    );
    assert.ok(relayCardText, 'Expected user-visible relay card as text message (BLOCKING 1 fix)');

    // Key assertion 3: malformed_toolcall_detected MUST NOT leak to caller (BLOCKING 2 fix)
    const detectedLeaks = msgs.filter((m) => {
      try {
        return m.type === 'system_info' && JSON.parse(m.content ?? '{}').type === 'malformed_toolcall_detected';
      } catch {
        return false;
      }
    });
    assert.equal(
      detectedLeaks.length,
      0,
      `malformed_toolcall_detected must NOT leak to caller. Got ${detectedLeaks.length} leaks`,
    );

    // Key assertion 4: relay card text must NOT contain "请重新发送请求" (BLOCKING 4 fix)
    if (relayCardText) {
      assert.ok(
        !relayCardText.content.includes('请重新发送请求'),
        'Relay card must not say "请重新发送请求" — relay is automatic, task不丢',
      );
    }
  });

  test('invokeSingleCat final malformed fallback always emits done so callers are not left hanging', async () => {
    // P1 #2 fix: provider done is consumed by the suppression path (continue); the final fallback
    // emits card/signal/error then breaks. Without an explicit done, route-serial's doneMsg stays
    // null and direct invokeSingleCat consumers never receive the terminal done/isFinal signal.
    const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    const malformedService = {
      async *invoke(_prompt, _opts) {
        yield {
          type: 'system_info',
          catId: 'opus48',
          content: JSON.stringify({ type: 'malformed_toolcall_detected', sessionId: 'ses-done-test' }),
          timestamp: Date.now(),
        };
        yield {
          type: 'error',
          catId: 'opus48',
          error: 'malformed_toolcall: thinking-only',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'opus48', timestamp: Date.now() };
      },
    };
    // Same minimal deps structure as BLOCKING-3 test
    let regCounterDone = 0;
    const depsForDoneTest = {
      registry: {
        create: async () => ({
          invocationId: `inv-done-${++regCounterDone}`,
          callbackToken: `tok-done-${regCounterDone}`,
        }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    };

    const msgs = [];
    for await (const msg of invokeSingleCat(depsForDoneTest, {
      catId: 'opus48',
      service: malformedService,
      prompt: 'test done after final fallback',
      userId: 'user-done-test',
      threadId: 'thread-done-test',
      isLastCat: true,
    })) {
      msgs.push(msg);
    }

    const doneMsg = msgs.find((m) => m.type === 'done');
    assert.ok(
      doneMsg,
      'invokeSingleCat must emit done even after final malformed fallback (P1 #2: callers must not hang)',
    );
  });
});

// ── AC-B6 (P1 7th): malformed after content output → honest notice, no retry ──
//
// When Claude has already emitted text/tool_use output and then the final assistant turn is
// malformed (thinking-only), retrying would re-run the original prompt from scratch — duplicating
// tool actions and user-visible content. Instead: suppress the raw "malformed_toolcall:" error
// and yield an honest partial-output text notice ("手抖了...").
// Other self-heal paths (prompt limit, context overflow) all guard on !attemptHasContentOutput.
// F215 malformed must do the same, and additionally replace the misleading error with a notice.

describe('F215 AC-B6 (P1 7th): malformed after content output → honest notice, no retry', () => {
  test('raw malformed error replaced with partial-output notice when attemptHasContentOutput=true', async () => {
    // Tests at invokeSingleCat level (not ClaudeAgentService) because the guard is in invokeSingleCat.
    // Mock service: emits text (content output), then malformed detected + error + done.
    // Expected: raw "malformed_toolcall:" error is suppressed + replaced with honest text notice.
    // No retry fires (would duplicate tool actions).
    const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');

    const contentThenMalformedService = {
      async *invoke(_prompt, _opts) {
        // First: emit text (sets attemptHasContentOutput=true)
        yield { type: 'text', catId: 'opus48', content: 'I ran a tool and got results.', timestamp: Date.now() };
        // Then: malformed detected + error (what ClaudeAgentService emits on form-A malformed)
        yield {
          type: 'system_info',
          catId: 'opus48',
          content: JSON.stringify({ type: 'malformed_toolcall_detected', sessionId: 'ses-content-mal' }),
          timestamp: Date.now(),
        };
        yield {
          type: 'error',
          catId: 'opus48',
          error: 'malformed_toolcall: thinking-only after content output',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'opus48', timestamp: Date.now() };
      },
    };
    let regCounterB6 = 0;
    const depsB6 = {
      registry: {
        create: async () => ({ invocationId: `inv-b6-${++regCounterB6}`, callbackToken: `tok-b6-${regCounterB6}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    };

    let invokeCount = 0;
    const trackingService = {
      async *invoke(_prompt, _opts) {
        invokeCount++;
        yield* contentThenMalformedService.invoke(_prompt, _opts);
      },
    };

    const msgs = [];
    for await (const msg of invokeSingleCat(depsB6, {
      catId: 'opus48',
      service: trackingService,
      prompt: 'content then malformed test',
      userId: 'user-b6',
      threadId: 'thread-b6',
      isLastCat: true,
    })) {
      msgs.push(msg);
    }

    // When content was already emitted, malformed error must NOT trigger a retry
    // (re-running the prompt would duplicate tool actions).
    // Guard: !attemptHasContentOutput — same as other self-heal paths.
    // Current bug: NO guard → service is called twice (retry happens despite content output).
    assert.equal(
      invokeCount,
      1,
      `service must be called exactly once when content output was emitted — no retry (P1: prevent duplicate tool actions). Was called: ${invokeCount}`,
    );

    // AC-B6 UX fix (砚砚 2026-05-30): raw "系统已触发恢复流程" error must NOT reach user.
    // When content was already emitted, the system does NOT retry — so saying "已触发恢复流程"
    // is a lie. The raw malformed error must be suppressed and replaced with an honest
    // partial-output notice (text type).
    const misleadingError = msgs.find(
      (m) => m.type === 'error' && typeof m.error === 'string' && m.error.startsWith('malformed_toolcall:'),
    );
    assert.equal(
      misleadingError,
      undefined,
      `raw malformed_toolcall: error must NOT reach user when content was already emitted. Got: ${JSON.stringify(misleadingError)}`,
    );

    // A honest partial-output notice (text type) must be emitted instead.
    const partialOutputNotice = msgs.find(
      (m) =>
        m.type === 'text' &&
        typeof m.content === 'string' &&
        m.content.includes('手抖') &&
        !m.content.includes('系统已触发恢复流程'),
    );
    assert.ok(
      partialOutputNotice,
      `An honest partial-output notice (text type) must be emitted when content was already emitted before malformed. Got types: ${msgs.map((m) => m.type).join(',')}`,
    );
  });
});

// ── AC-B7 (production hotfix): system_info/rate_limit must NOT block malformed recovery ──
//
// Production bug (砚砚 root cause analysis 2026-05-30):
// attemptHasContentOutput = true was set for system_info (rate_limit_event / agent_loop)
// because the condition excluded only error/done/session_init/provider_signal/liveness_signal/status
// but NOT system_info.
// Result: 136-event long Claude invocation had rate_limit system_info events before the
// thinking-only malformed turn → attemptHasContentOutput=true → malformed suppress guard failed
// → seal/retry/46接力 all skipped → user saw bare malformed error.
//
// Fix: attemptHasContentOutput must only be set by replay-sensitive types:
// text / tool_use / tool_result (types that would cause duplicate side-effects on retry).
// system_info, status, invocation_metrics, agent_loop etc. are metadata, not model output.

describe('F215 AC-B7 (hotfix): system_info/rate_limit before malformed must NOT block recovery', () => {
  test('malformed retry triggers when system_info (rate_limit) preceded the malformed turn', async () => {
    // Regression test for production bug: service emits system_info THEN malformed.
    // With the bug: attemptHasContentOutput=true → suppress guard fails → no retry.
    // After fix: system_info does NOT set attemptHasContentOutput → retry fires.
    const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');

    let invokeCount = 0;
    const rateLimitThenMalformedService = {
      async *invoke(_prompt, _opts) {
        invokeCount++;
        // system_info rate_limit (what ClaudeAgentService emits from transformClaudeEvent rate_limit_event)
        yield {
          type: 'system_info',
          catId: 'opus48',
          content: JSON.stringify({ type: 'rate_limit', message: 'throttled' }),
          timestamp: Date.now(),
        };
        // Then malformed (thinking-only)
        yield {
          type: 'system_info',
          catId: 'opus48',
          content: JSON.stringify({ type: 'malformed_toolcall_detected', sessionId: `ses-rl-${invokeCount}` }),
          timestamp: Date.now(),
        };
        yield {
          type: 'error',
          catId: 'opus48',
          error: 'malformed_toolcall: thinking-only after rate_limit',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'opus48', timestamp: Date.now() };
      },
    };
    let regCounterB7 = 0;
    const depsB7 = {
      registry: {
        create: async () => ({
          invocationId: `inv-b7-${++regCounterB7}`,
          callbackToken: `tok-b7-${regCounterB7}`,
        }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    };

    const msgs = [];
    for await (const msg of invokeSingleCat(depsB7, {
      catId: 'opus48',
      service: rateLimitThenMalformedService,
      prompt: 'rate_limit then malformed test',
      userId: 'user-b7',
      threadId: 'thread-b7',
      isLastCat: true,
    })) {
      msgs.push(msg);
    }

    // Service MUST be called more than once (retry fired) — system_info must NOT block recovery
    assert.ok(
      invokeCount > 1,
      `Service must be called >1 time (retry fired). Was called: ${invokeCount}. system_info/rate_limit must not set attemptHasContentOutput (production bug)`,
    );
  });
});

// ── AC-C1/C2 integration: isMalformedToolCallError helper ──
// These test the helper function used by invoke-single-cat for detection.

describe('F215 AC-C1: isMalformedToolCallError detection helper', () => {
  test('isMalformedToolCallError detects malformed_toolcall: prefix', async () => {
    const { isMalformedToolCallError } = await import(
      '../dist/domains/cats/services/agents/invocation/invoke-helpers.js'
    );

    assert.equal(
      isMalformedToolCallError('malformed_toolcall: Opus 炸毛了——thinking-only 输出，无 tool_use / text block'),
      true,
      'Should detect malformed_toolcall: prefix',
    );
    assert.equal(
      isMalformedToolCallError('malformed_toolcall: anything'),
      true,
      'Should detect any malformed_toolcall: prefix',
    );
    assert.equal(
      isMalformedToolCallError('No conversation found with session ID abc'),
      false,
      'Should not match missing session error',
    );
    assert.equal(
      isMalformedToolCallError('Claude CLI: 检测到损坏的 thinking signature'),
      false,
      'Should not match thinking signature error',
    );
    assert.equal(isMalformedToolCallError(undefined), false, 'Should not match undefined');
    assert.equal(isMalformedToolCallError(''), false, 'Should not match empty string');
  });
});
