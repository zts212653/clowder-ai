// @vitest-environment jsdom
/**
 * Consolidated foreground `useAgentMessages` tests for `system_info` events,
 * `rich_block` correlation, `web_search` / `freshness_supplement`, AGY progress,
 * and PTY `invocation_usage` footer metadata.
 */
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useAgentMessages } from '@/hooks/useAgentMessages';
import { createChatStoreMockState, installUseAgentMessagesHarness } from './helpers/useAgentMessagesMockStore';

const storeState = createChatStoreMockState();

vi.mock('@/stores/chatStore', () => {
  const useChatStoreMock = Object.assign(() => storeState, { getState: () => storeState });
  return { useChatStore: useChatStoreMock };
});

describe('useAgentMessages system_info and rich_block handling', () => {
  const harness = installUseAgentMessagesHarness(useAgentMessages, storeState);

  function seedResponse(id: string, catId: string, invocationId: string) {
    storeState.messages.push({
      id,
      type: 'assistant',
      catId,
      content: '',
      origin: 'stream',
      isStreaming: true,
      timestamp: 1000,
      lifecycle: { kind: 'response', invocationId, targetId: catId, status: 'processing', startedAt: 1000 },
    });
  }

  describe('rich_block correlation', () => {
    it("rich_block with an explicit payload messageId lands in that post, not in the envelope's response", () => {
      harness.mount();
      storeState.messages.push(
        {
          id: 'resp-1',
          type: 'assistant',
          catId: 'opus',
          content: 'I am streaming...',
          isStreaming: true,
          origin: 'stream',
          timestamp: Date.now() - 1000,
        },
        {
          id: 'post-explicit-target',
          type: 'assistant',
          catId: 'opus',
          content: 'target message',
          origin: 'callback',
          timestamp: Date.now(),
        },
      );

      const testBlock = { id: 'block-3', kind: 'card', v: 1, title: 'test' };
      act(() => {
        harness.current?.handleAgentMessage({
          type: 'system_info',
          catId: 'opus',
          messageId: 'resp-1',
          content: JSON.stringify({ type: 'rich_block', block: testBlock, messageId: 'post-explicit-target' }),
        });
      });

      expect(storeState.appendRichBlockToThread).toHaveBeenCalledTimes(1);
      expect(storeState.appendRichBlockToThread).toHaveBeenCalledWith('thread-1', 'post-explicit-target', testBlock);
      expect(storeState.appendRichBlockToThread).not.toHaveBeenCalledWith('thread-1', 'resp-1', testBlock);
      expect(storeState.appendRichBlock).not.toHaveBeenCalled();
      expect(storeState.addMessage).not.toHaveBeenCalled();
    });
  });

  describe('F210-H1 agy_trajectory_progress frontend', () => {
    it('does not render agy_trajectory_progress as a system message bubble (active path)', () => {
      harness.mount();
      act(() => {
        harness.current?.handleAgentMessage({
          type: 'system_info',
          catId: 'gemini',
          content: JSON.stringify({
            type: 'agy_trajectory_progress',
            idx: 3,
            stepType: 15,
            status: 1,
            label: 'AGY trajectory step #3 (assistant activity) running',
          }),
        });
      });

      expect(storeState.addMessage).not.toHaveBeenCalled();
      expect(storeState.addMessageToThread).not.toHaveBeenCalled();
      expect(storeState.updateThreadCatStatus).toHaveBeenCalledWith(
        'thread-1',
        'gemini',
        'streaming',
        expect.stringContaining('AGY working · 4 steps · assistant activity'),
      );
    });

    it('formatAgyProgressDetail: N steps + latest semantic from backend label', async () => {
      const { formatAgyProgressDetail } = await import('@/hooks/system-info-visible');
      expect(formatAgyProgressDetail({ idx: 0, label: 'AGY trajectory step #0 (assistant activity) running' })).toBe(
        'AGY working · 1 step · assistant activity',
      );
      expect(formatAgyProgressDetail({ idx: 6, label: 'AGY trajectory step #6 (operation activity) completed' })).toBe(
        'AGY working · 7 steps · operation activity',
      );
      expect(formatAgyProgressDetail({ idx: 2, label: 'AGY trajectory step #2 completed' })).toBe(
        'AGY working · 3 steps · activity',
      );
    });
  });

  describe('system_info web_search and freshness_supplement', () => {
    it('consumes web_search JSON and appends a tool event to the named response (no raw JSON system bubble)', () => {
      storeState.addMessage.mockImplementation((message) => {
        storeState.messages = [...storeState.messages, message];
      });
      storeState.addMessageToThread.mockImplementation((_threadId, message) => {
        if (!storeState.messages.some((m) => m.id === message.id)) {
          storeState.messages = [...storeState.messages, message];
        }
      });

      harness.mount();
      act(() => {
        harness.current?.handleAgentMessage({
          type: 'text',
          catId: 'codex',
          content: 'hello',
          origin: 'stream',
          messageId: 'resp-1',
        });
      });

      expect(storeState.messages.filter((m) => m.type === 'assistant').map((m) => m.id)).toEqual(['resp-1']);

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'system_info',
          catId: 'codex',
          messageId: 'resp-1',
          content: JSON.stringify({ type: 'web_search', catId: 'codex', count: 1 }),
        });
      });

      expect(storeState.appendToolEventToThread).toHaveBeenCalledWith(
        'thread-1',
        'resp-1',
        expect.objectContaining({
          type: 'tool_use',
          label: expect.stringContaining('web_search'),
        }),
      );

      const systemJsonCalls = storeState.addMessage.mock.calls.filter(
        (call) => call[0]?.type === 'system' && String(call[0]?.content).includes('"web_search"'),
      );
      expect(systemJsonCalls).toHaveLength(0);
    });

    it('does not patch a newer same-cat bubble when an older supplement original is not loaded', () => {
      storeState.messages = [
        {
          id: 'msg-newer',
          type: 'assistant',
          catId: 'codex',
          content: 'newer unrelated answer',
          timestamp: 300,
        },
      ];
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'freshness_supplement',
            supplementId: 'f254-supplement:msg-older:1',
            lineageId: 'msg-older',
            originalMessageId: 'msg-older',
            threadId: 'thread-1',
            catId: 'codex',
            seq: 1,
            status: 'running',
            requiredCount: 1,
            updatedAt: 400,
          }),
        });
      });

      expect(storeState.patchMessage).not.toHaveBeenCalled();
      expect(storeState.patchThreadMessage).not.toHaveBeenCalled();
      expect(storeState.addMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'system', content: expect.stringContaining('freshness_supplement') }),
      );
    });
  });

  describe('F230 footer-parity: invocation_usage → metadata on the named response', () => {
    it('invocation_usage with model+provider writes metadata on the named response before usage', () => {
      seedResponse('resp-pty-001', 'sonnet', 'inv-pty-001');
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'system_info',
          catId: 'sonnet',
          messageId: 'resp-pty-001',
          content: JSON.stringify({
            type: 'invocation_usage',
            catId: 'sonnet',
            usage: { inputTokens: 0, outputTokens: 1042, cacheReadTokens: 55932 },
            model: 'claude-sonnet-4-6',
            provider: 'claude_interactive_pty',
          }),
        });
      });

      expect(storeState.setThreadMessageMetadata).toHaveBeenCalledWith(
        'thread-1',
        'resp-pty-001',
        expect.objectContaining({
          model: 'claude-sonnet-4-6',
          provider: 'claude_interactive_pty',
        }),
      );
      expect(storeState.setThreadMessageUsage).toHaveBeenCalledWith(
        'thread-1',
        'resp-pty-001',
        expect.objectContaining({ outputTokens: 1042 }),
      );

      const metaOrder = storeState.setThreadMessageMetadata.mock.invocationCallOrder[0];
      const usageOrder = storeState.setThreadMessageUsage.mock.invocationCallOrder[0];
      expect(metaOrder).toBeLessThan(usageOrder);
    });

    it('invocation_usage WITHOUT model/provider → metadata NOT written (backward compat)', () => {
      seedResponse('resp-legacy-001', 'opus', 'inv-legacy-001');
      harness.mount();

      act(() => {
        harness.current?.handleAgentMessage({
          type: 'system_info',
          catId: 'opus',
          messageId: 'resp-legacy-001',
          content: JSON.stringify({
            type: 'invocation_usage',
            catId: 'opus',
            usage: { inputTokens: 100, outputTokens: 50 },
          }),
        });
      });

      expect(storeState.setThreadMessageMetadata).not.toHaveBeenCalled();
      expect(storeState.setMessageMetadata).not.toHaveBeenCalled();
      expect(storeState.setThreadMessageUsage).toHaveBeenCalledWith(
        'thread-1',
        'resp-legacy-001',
        expect.objectContaining({ inputTokens: 100 }),
      );
    });

    it('keeps Sol usage internal and writes the footer when cat-level telemetry projection throws', () => {
      seedResponse('resp-sol-usage', 'codex-sol', 'inv-sol-usage');
      storeState.setCatInvocation.mockImplementationOnce(() => {
        throw new Error('simulated synchronous cat telemetry projection failure');
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      harness.mount();
      try {
        act(() => {
          harness.current?.handleAgentMessage({
            type: 'system_info',
            catId: 'codex-sol',
            messageId: 'resp-sol-usage',
            content: JSON.stringify({
              type: 'invocation_usage',
              catId: 'codex-sol',
              usage: {
                inputTokens: 126626,
                outputTokens: 2017,
                cacheReadTokens: 125696,
                lastTurnInputTokens: 126626,
                contextUsedTokens: 126626,
              },
              model: 'gpt-5.6-sol',
              provider: 'openai',
            }),
          });
        });
        expect(warnSpy).toHaveBeenCalledWith(
          '[system_info] active internal projection failed; payload suppressed',
          expect.objectContaining({ catId: 'codex-sol' }),
        );
      } finally {
        warnSpy.mockRestore();
      }

      expect(storeState.setThreadMessageMetadata).toHaveBeenCalledWith('thread-1', 'resp-sol-usage', {
        model: 'gpt-5.6-sol',
        provider: 'openai',
      });
      expect(storeState.setThreadMessageUsage).toHaveBeenCalledWith(
        'thread-1',
        'resp-sol-usage',
        expect.objectContaining({ inputTokens: 126626, outputTokens: 2017, cacheReadTokens: 125696 }),
      );
      expect(storeState.addMessage).not.toHaveBeenCalled();
      expect(storeState.addMessageToThread).not.toHaveBeenCalled();
    });
  });
});
