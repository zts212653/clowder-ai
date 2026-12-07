// @vitest-environment jsdom
/**
 * Consolidated foreground `useAgentMessages` active-write and slot-lifecycle tests:
 * - F194 live A2A post_message no-swallow (named-message contract)
 * - Response writes without placeholder recovery (callback isolation, hydration, reply metadata, replace mode)
 * - Bug-G stale terminal events & retired projection guards
 */
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useAgentMessages } from '@/hooks/useAgentMessages';
import {
  createChatStoreMockState,
  installUseAgentMessagesHarness,
  type MockChatMessage,
} from './helpers/useAgentMessagesMockStore';

const storeState = createChatStoreMockState({ statefulThreadWrites: true });

vi.mock('@/stores/chatStore', () => {
  const useChatStoreMock = Object.assign(() => storeState, { getState: () => storeState });
  return { useChatStore: useChatStoreMock };
});

describe('useAgentMessages active writes, hydration, and stale terminal guards', () => {
  const harness = installUseAgentMessagesHarness(useAgentMessages, storeState);

  describe('F194 live A2A post_message no-swallow (named-message contract on live path)', () => {
    const PARENT_INV = 'parent-chain-inv-1';
    const TURN_INV = 'turn-inv-1';
    const RESPONSE_ID = 'resp-1';

    function streamWorkLogPrelude() {
      harness.current?.handleAgentMessage({
        type: 'system_info',
        catId: 'sonnet',
        content: JSON.stringify({ type: 'thinking', catId: 'sonnet', text: '正在思考探针计划' }),
        messageId: RESPONSE_ID,
        invocationId: PARENT_INV,
        turnInvocationId: TURN_INV,
        threadId: 'thread-1',
        timestamp: 1000,
      });
      harness.current?.handleAgentMessage({
        type: 'tool_use',
        catId: 'sonnet',
        toolName: 'Read',
        messageId: RESPONSE_ID,
        invocationId: PARENT_INV,
        turnInvocationId: TURN_INV,
        origin: 'stream',
        threadId: 'thread-1',
        timestamp: 1100,
      });
    }

    function postMsg(content: string, messageId: string, timestamp: number) {
      harness.current?.handleAgentMessage({
        type: 'text',
        catId: 'sonnet',
        content,
        messageId,
        invocationId: PARENT_INV,
        turnInvocationId: TURN_INV,
        origin: 'callback',
        extra: { isExplicitPost: true },
        threadId: 'thread-1',
        timestamp,
      });
    }

    function assistantRows(): MockChatMessage[] {
      return storeState.messages.filter((m) => m.type === 'assistant' && m.catId === 'sonnet');
    }

    it('keeps both own-id post_messages as separate records (no swallow chain)', () => {
      harness.mount();
      act(() => {
        streamWorkLogPrelude();
        postMsg('探针A：开场正式消息', 'srv-msg-A', 2000);
        postMsg('探针B：收尾正式消息', 'srv-msg-B', 3000);
      });

      const contents = assistantRows().map((m) => m.content);
      expect(contents).toContain('探针A：开场正式消息');
      expect(contents).toContain('探针B：收尾正式消息');
      const ids = assistantRows().map((m) => m.id);
      expect(ids).toContain('srv-msg-A');
      expect(ids).toContain('srv-msg-B');
      expect(ids).toContain(RESPONSE_ID);
    });

    it('replaying the same speech messageId is idempotent (no duplicate bubble)', () => {
      harness.mount();
      act(() => {
        streamWorkLogPrelude();
        postMsg('探针A：开场正式消息', 'srv-msg-A', 2000);
        postMsg('探针A：开场正式消息', 'srv-msg-A', 2100);
      });
      expect(assistantRows().filter((m) => m.id === 'srv-msg-A')).toHaveLength(1);
    });

    it('preserves the thinking/tools-only work-log response when post_message arrives mid-turn', () => {
      harness.mount();
      act(() => {
        streamWorkLogPrelude();
        postMsg('探针A：开场正式消息', 'srv-msg-A', 2000);
      });

      const rows = assistantRows();
      const streamRow = rows.find((m) => m.origin === 'stream');
      expect(streamRow, 'stream work-log row must survive post_message').toBeTruthy();
      expect(streamRow?.id).toBe(RESPONSE_ID);
      expect(streamRow?.toolEvents?.length ?? 0).toBeGreaterThan(0);

      const callbackRow = rows.find((m) => m.origin === 'callback');
      expect(callbackRow?.id).toBe('srv-msg-A');
      expect(callbackRow?.content).toBe('探针A：开场正式消息');
      expect(callbackRow?.id).not.toBe(streamRow?.id);
    });

    it('post_message must not flip or hijack the streaming state of the work-log response', () => {
      harness.mount();
      act(() => {
        streamWorkLogPrelude();
      });
      expect(assistantRows().filter((m) => m.isStreaming === true).length).toBeGreaterThan(0);

      act(() => {
        postMsg('探针A：开场正式消息', 'srv-msg-A', 2000);
      });

      const streamRow = assistantRows().find((m) => m.origin === 'stream');
      expect(streamRow, 'work-log bubble must not be consumed by speech').toBeTruthy();
      expect(streamRow?.id).toBe(RESPONSE_ID);
      expect(streamRow?.isStreaming).toBe(true);
    });
  });

  describe('response writes (no placeholder recovery)', () => {
    it('does not reuse an existing post_msg callback message as the stream/tool container', () => {
      storeState.messages = [
        {
          id: 'post-callback',
          type: 'assistant',
          catId: 'opus',
          content: 'post_msg speech should stay separate',
          isStreaming: false,
          origin: 'callback',
          extra: { stream: { invocationId: 'inv-parent', turnInvocationId: 'turn-active' } },
          timestamp: Date.now() - 1000,
        },
      ];
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'tool_use',
          catId: 'opus',
          messageId: 'resp-1',
          invocationId: 'inv-parent',
          turnInvocationId: 'turn-active',
          toolName: 'command_execution',
          toolInput: { command: 'git status' },
        });
      });

      expect(storeState.appendToolEventToThread).not.toHaveBeenCalledWith(
        'thread-1',
        'post-callback',
        expect.anything(),
      );
      const response = storeState.messages.find((m) => m.id === 'resp-1');
      const post = storeState.messages.find((m) => m.id === 'post-callback');
      expect(response).toMatchObject({ type: 'assistant', catId: 'opus', origin: 'stream', isStreaming: true });
      expect(response?.toolEvents?.length ?? 0).toBeGreaterThan(0);
      expect(post).toMatchObject({
        type: 'assistant',
        catId: 'opus',
        origin: 'callback',
        content: 'post_msg speech should stay separate',
        isStreaming: false,
      });
      expect(post?.toolEvents).toBeUndefined();
    });

    it('keeps writing into the response after replace hydration swaps in its stored copy mid-stream', () => {
      storeState.catInvocations = { opus: { invocationId: 'inv-live-1' } };
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'text',
          catId: 'opus',
          content: 'hello',
          origin: 'stream',
          messageId: 'resp-1',
        });
      });
      expect(storeState.messages.map((m) => m.id)).toEqual(['resp-1']);

      storeState.messages = [
        {
          id: 'resp-1',
          type: 'assistant',
          catId: 'opus',
          content: 'hello',
          origin: 'stream',
          extra: { stream: { invocationId: 'inv-live-1' } },
          isStreaming: false,
          timestamp: Date.now(),
        },
      ];
      vi.clearAllMocks();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'text',
          catId: 'opus',
          content: ' world',
          origin: 'stream',
          messageId: 'resp-1',
        });
      });

      expect(storeState.addMessageToThread).not.toHaveBeenCalled();
      expect(storeState.appendToThreadMessage).toHaveBeenCalledWith('thread-1', 'resp-1', ' world');
      expect(storeState.setThreadMessageStreaming).toHaveBeenCalledWith('thread-1', 'resp-1', true);
      expect(storeState.messages).toEqual([expect.objectContaining({ id: 'resp-1', content: 'hello world' })]);
    });

    it('preserves reply threading metadata on the response a stream chunk creates', () => {
      harness.mount();
      act(() => {
        harness.current?.handleAgentMessage({
          type: 'text',
          catId: 'codex',
          content: '收到，我来处理',
          origin: 'stream',
          messageId: 'resp-1',
          replyTo: 'msg-parent-1',
          replyPreview: { senderCatId: 'opus', content: '@缅因猫 帮忙看一下' },
        });
      });

      expect(storeState.messages.find((m) => m.id === 'resp-1')).toMatchObject({
        type: 'assistant',
        catId: 'codex',
        origin: 'stream',
        content: '收到，我来处理',
        replyTo: 'msg-parent-1',
        replyPreview: { senderCatId: 'opus', content: '@缅因猫 帮忙看一下' },
      });
    });

    it('replaces the response content instead of appending on replace-mode text', () => {
      storeState.messages = [
        {
          id: 'resp-1',
          type: 'assistant',
          catId: 'opus',
          content: '第一段。第二段。',
          isStreaming: true,
          origin: 'stream',
          timestamp: Date.now(),
        },
      ];
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'text',
          catId: 'opus',
          content: '第一段。插入一句。第二段。',
          textMode: 'replace',
          origin: 'stream',
          messageId: 'resp-1',
        });
      });

      expect(storeState.patchThreadMessage).toHaveBeenCalledWith('thread-1', 'resp-1', {
        content: '第一段。插入一句。第二段。',
      });
      expect(storeState.appendToThreadMessage).not.toHaveBeenCalled();
      expect(storeState.messages[0]?.content).toBe('第一段。插入一句。第二段。');
    });
  });

  describe('stale terminal events (Bug-G) + retired projections', () => {
    function pushInv2Response(id: string) {
      storeState.messages.push({
        id,
        type: 'assistant',
        catId: 'opus',
        content: 'invocation 2 partial',
        isStreaming: true,
        origin: 'stream',
        lifecycle: { kind: 'response', invocationId: 'inv-2', targetId: 'opus', status: 'processing', startedAt: 1000 },
        timestamp: Date.now(),
      });
    }

    it('ignores retired a2a_handoff projection events', () => {
      storeState.addMessage.mockImplementation((msg) => {
        storeState.messages.push(msg);
      });
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'a2a_handoff',
          catId: 'codex',
          content: '布偶猫 → 缅因猫',
          timestamp: 1700000000123,
        });
      });

      expect(storeState.addMessage).not.toHaveBeenCalled();
      expect(storeState.addMessageToThread).not.toHaveBeenCalled();
      expect(storeState.messages).toHaveLength(0);
    });

    it('Bug-G stale-done isFinal cleanup: stale done(isFinal=true) must NOT trigger global teardown when activeInvocations is empty', () => {
      harness.mount();
      pushInv2Response('resp-inv2-isfinal-global');
      storeState.catInvocations = { opus: { invocationId: 'inv-2' } };
      storeState.activeInvocations = {};
      vi.clearAllMocks();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'done',
          catId: 'opus',
          invocationId: 'inv-1',
          messageId: 'resp-inv1',
          isFinal: true,
        });
      });

      expect(storeState.setLoading, 'stale done must not clear global loading').not.toHaveBeenCalledWith(false);
      expect(storeState.setIntentMode).not.toHaveBeenCalled();
      expect(storeState.clearCatStatuses).not.toHaveBeenCalled();
      expect(storeState.messages.find((m) => m.id === 'resp-inv2-isfinal-global')?.isStreaming).toBe(true);
    });

    it('Bug-G stale-done direct cleanup: stale done(inv-1) still clears matching catInvocations.direct=inv-1', () => {
      harness.mount();
      const inv2ResponseId = 'resp-inv2-stale-direct-cleanup';
      pushInv2Response(inv2ResponseId);
      storeState.catInvocations = { opus: { invocationId: 'inv-1' } };
      storeState.activeInvocations = { 'inv-2': { catId: 'opus', mode: 'stream' } };
      vi.clearAllMocks();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'done',
          catId: 'opus',
          invocationId: 'inv-1',
          messageId: 'resp-inv1',
          isFinal: false,
        });
      });

      expect(storeState.setThreadMessageStreaming).not.toHaveBeenCalledWith('thread-1', inv2ResponseId, false);
      expect(storeState.messages.find((m) => m.id === inv2ResponseId)?.isStreaming).toBe(true);
      expect(storeState.setCatInvocation).toHaveBeenCalledWith('opus', { invocationId: undefined });
      expect(storeState.catInvocations.opus?.invocationId, 'stale direct=inv-1 must be cleared').toBeUndefined();
    });

    it('Bug-G stale-done direct cleanup guard: stale done(inv-1) must NOT clobber fresh direct=inv-2', () => {
      harness.mount();
      pushInv2Response('resp-inv2-direct-fresh');
      storeState.catInvocations = { opus: { invocationId: 'inv-2' } };
      storeState.activeInvocations = { 'inv-2': { catId: 'opus', mode: 'stream' } };
      vi.clearAllMocks();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'done',
          catId: 'opus',
          invocationId: 'inv-1',
          messageId: 'resp-inv1',
          isFinal: false,
        });
      });

      expect(storeState.setCatInvocation).not.toHaveBeenCalledWith('opus', { invocationId: undefined });
      expect(storeState.catInvocations.opus?.invocationId, 'fresh direct=inv-2 must survive stale done').toBe('inv-2');
    });

    it('Bug-G stale-done guard: stale done(inv-1) must NOT delete hydrated slot representing current invocation', () => {
      harness.mount();
      const inv2ResponseId = 'resp-inv2-hydrated-stale-done';
      pushInv2Response(inv2ResponseId);
      storeState.catInvocations = { opus: { invocationId: 'inv-2' } };
      storeState.activeInvocations = { 'hydrated-thread-1-opus': { catId: 'opus', mode: 'stream' } };
      vi.clearAllMocks();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'done',
          catId: 'opus',
          invocationId: 'inv-1',
          messageId: 'resp-inv1',
          isFinal: true,
        });
      });

      expect(storeState.removeActiveInvocation).not.toHaveBeenCalledWith('hydrated-thread-1-opus');
      expect(storeState.setLoading).not.toHaveBeenCalledWith(false);
      expect(storeState.setThreadMessageStreaming).not.toHaveBeenCalledWith('thread-1', inv2ResponseId, false);
      expect(storeState.activeInvocations['hydrated-thread-1-opus'], 'hydrated slot must survive').toBeDefined();
    });
  });
});
