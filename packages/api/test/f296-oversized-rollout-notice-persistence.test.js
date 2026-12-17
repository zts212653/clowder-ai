import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { persistUserFacingSystemInfoNotices } from '../dist/domains/cats/services/agents/routing/persist-system-info-warnings.js';
import { isUserFacingSystemInfoContent } from '../dist/domains/cats/services/agents/routing/route-helpers.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';

function lifecycle(status, overrides = {}) {
  return JSON.stringify({
    type: 'session_rollover_lifecycle',
    v: 1,
    rolloverId: 'inv-oversized-1:codex-native-resume',
    status,
    reason: 'oversized_retire',
    ...overrides,
  });
}

async function persistedLifecycleMessages(store, contents) {
  await persistUserFacingSystemInfoNotices({
    messageStore: store,
    threadId: 'thread-owner',
    catId: 'codex-sol',
    contents,
  });
  return (await store.getByThread('thread-owner')).filter(
    (message) => message.source?.connector === 'session-rollover-lifecycle',
  );
}

describe('F296 oversized native rollover response-owned diagnostics', () => {
  it('keeps lifecycle stages out of History because the response bubble owns execution status', async () => {
    const store = new MessageStore();
    const pending = lifecycle('pending');
    const succeeded = lifecycle('succeeded');

    assert.equal(isUserFacingSystemInfoContent(pending), true);
    const messages = await persistedLifecycleMessages(store, [pending, pending, succeeded, succeeded]);

    assert.equal(messages.length, 0);
  });

  it('does not append a second system row for a failed response-owned rollover', async () => {
    const store = new MessageStore();
    const failed = lifecycle('failed', { failureStage: 'seal_finalize' });
    const messages = await persistedLifecycleMessages(store, [
      lifecycle('failed'),
      lifecycle('succeeded', { reason: 'invented_reason' }),
      lifecycle('pending', { rolloverId: '' }),
      lifecycle('pending', { v: 2 }),
      failed,
      failed,
    ]);

    assert.equal(messages.length, 0);
  });

  it('does not create another warning result for an exact failed response regardless of wording', async () => {
    const store = new MessageStore();
    const failureText = 'Codex CLI: CLI 异常退出 (code=1)';
    const response = store.append({
      userId: 'owner',
      threadId: 'thread-owner',
      from: { kind: 'agent', catId: 'codex-sol' },
      content: failureText,
      mentions: [],
      timestamp: 100,
      lifecycle: {
        kind: 'response',
        orderKey: 'r-order',
        invocationId: 'failed-child',
        targetId: 'codex-sol',
        inputEntryIds: [],
        inputMessageIds: [],
        status: 'failed',
        startedAt: 100,
        completedAt: 200,
      },
    });

    await persistUserFacingSystemInfoNotices({
      messageStore: store,
      threadId: 'thread-owner',
      catId: 'codex-sol',
      responseMessageId: response.id,
      expectedDispatchInvocationId: 'failed-child',
      contents: [
        JSON.stringify({ type: 'warning', presentation: 'user_action_required', message: failureText }),
        JSON.stringify({
          type: 'warning',
          presentation: 'user_action_required',
          message: 'The provider disconnected; reauthorize to try again',
        }),
      ],
    });

    const warnings = (await store.getByThread('thread-owner')).filter(
      (message) => message.source?.connector === 'system-warning',
    );
    assert.deepEqual(warnings, []);
    assert.equal(store.getByThread('thread-owner').length, 1);
    assert.equal(store.getById(response.id).content, failureText);
  });

  it('does not persist an unclassified provider diagnostic as a conversation notice', async () => {
    const store = new MessageStore();

    await persistUserFacingSystemInfoNotices({
      messageStore: store,
      threadId: 'thread-owner',
      catId: 'codex-sol',
      contents: [JSON.stringify({ type: 'warning', message: 'Model metadata not found; using fallback metadata' })],
    });

    assert.equal(
      (await store.getByThread('thread-owner')).some((message) => message.source?.connector === 'system-warning'),
      false,
    );
  });

  for (const mismatch of [
    { threadId: 'other-thread' },
    { targetId: 'opus' },
    { invocationId: 'other-child' },
    { status: 'completed' },
  ]) {
    it(`does not borrow failure ownership from a mismatched response ${JSON.stringify(mismatch)}`, async () => {
      const store = new MessageStore();
      const response = store.append({
        userId: 'owner',
        threadId: mismatch.threadId ?? 'thread-owner',
        from: { kind: 'agent', catId: 'codex-sol' },
        content: 'failure',
        mentions: [],
        timestamp: 100,
        lifecycle: {
          kind: 'response',
          orderKey: 'scope-order',
          invocationId: 'failed-child',
          targetId: 'codex-sol',
          inputEntryIds: [],
          inputMessageIds: [],
          status: 'failed',
          startedAt: 100,
          completedAt: 200,
          ...mismatch,
        },
      });
      await persistUserFacingSystemInfoNotices({
        messageStore: store,
        threadId: 'thread-owner',
        catId: 'codex-sol',
        responseMessageId: response.id,
        expectedDispatchInvocationId: 'failed-child',
        contents: [
          JSON.stringify({ type: 'warning', presentation: 'user_action_required', message: 'please authorize' }),
        ],
      });
      assert.equal(
        store.getByThread('thread-owner').filter((message) => message.source?.connector === 'system-warning').length,
        1,
      );
    });
  }

  it('persists native_binding_changed session seal notices idempotently with TTL=0 while keeping internal seals quiet', async () => {
    const store = new MessageStore();
    const nativeSeal = JSON.stringify({
      type: 'session_seal_requested',
      catId: 'gemini38',
      sessionId: 'sess-native-1',
      sessionSeq: 1,
      reason: 'native_binding_changed',
    });
    const identitySeal = JSON.stringify({
      type: 'session_seal_requested',
      catId: 'gemini38',
      sessionId: 'sess-native-identity-2',
      sessionSeq: 2,
      reason: 'native_binding_changed',
      identityChanged: true,
    });
    const runtimeReplacement = JSON.stringify({
      type: 'session_seal_requested',
      catId: 'gemini38',
      sessionId: 'sess-runtime-2',
      sessionSeq: 2,
      reason: 'runtime_replacement',
    });
    const contextThreshold = JSON.stringify({
      type: 'session_seal_requested',
      catId: 'gemini38',
      sessionId: 'sess-threshold-3',
      sessionSeq: 3,
      reason: 'context_threshold',
    });

    assert.equal(isUserFacingSystemInfoContent(nativeSeal), true);
    await persistUserFacingSystemInfoNotices({
      messageStore: store,
      threadId: 'thread-owner',
      catId: 'gemini38',
      contents: [nativeSeal, nativeSeal, identitySeal, runtimeReplacement, contextThreshold],
    });

    const rows = await store.getByThread('thread-owner');
    assert.equal(
      rows.length,
      2,
      'only native_binding_changed notices are persisted and duplicate sessionId is deduplicated',
    );
    assert.equal(rows[0].source?.connector, 'native-session-seal');
    assert.equal(rows[0].ttlSeconds, undefined, 'persisted user-visible notice must have TTL=0');
    assert.match(rows[0].content, /原生配置已更新，会话 #1 已封存（原历史已保留）；正在尝试在新会话中继续/);
    assert.doesNotMatch(rows[0].content, /已在新会话中继续/);
    assert.doesNotMatch(rows[0].content, /带上历史/);
    assert.match(rows[1].content, /角色身份已更新，会话 #2 已封存（原历史已保留）；正在尝试在新会话中继续/);
    assert.doesNotMatch(rows[1].content, /已在新会话中继续/);
    assert.doesNotMatch(rows[1].content, /带上历史/);
  });

  it('keeps persisted native_binding_changed notice accurate when the turn later fails during replacement creation', async () => {
    const store = new MessageStore();
    const failedResponse = store.append({
      userId: 'owner',
      threadId: 'thread-owner',
      from: { kind: 'agent', catId: 'gemini38' },
      content: 'native_replacement_store_offline',
      mentions: [],
      timestamp: 100,
      lifecycle: {
        kind: 'response',
        orderKey: 'r-seal-fail',
        invocationId: 'inv-seal-fail',
        targetId: 'gemini38',
        inputEntryIds: [],
        inputMessageIds: [],
        status: 'failed',
        startedAt: 100,
        completedAt: 200,
      },
    });
    const nativeSeal = JSON.stringify({
      type: 'session_seal_requested',
      catId: 'gemini38',
      sessionId: 'sess-native-failed-replacement',
      sessionSeq: 3,
      reason: 'native_binding_changed',
    });

    await persistUserFacingSystemInfoNotices({
      messageStore: store,
      threadId: 'thread-owner',
      catId: 'gemini38',
      responseMessageId: failedResponse.id,
      expectedDispatchInvocationId: 'inv-seal-fail',
      contents: [nativeSeal],
    });

    const sealRows = (await store.getByThread('thread-owner')).filter(
      (message) => message.source?.connector === 'native-session-seal',
    );
    assert.equal(sealRows.length, 1);
    assert.match(sealRows[0].content, /原生配置已更新，会话 #3 已封存（原历史已保留）；正在尝试在新会话中继续/);
    assert.doesNotMatch(sealRows[0].content, /已在新会话中继续/);
    assert.doesNotMatch(sealRows[0].content, /本轮已在新会话中继续/);
    assert.doesNotMatch(sealRows[0].content, /带上历史/);
  });
});
