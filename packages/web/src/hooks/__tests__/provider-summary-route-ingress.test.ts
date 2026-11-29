// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import recorded from '../../../test/fixtures/provider-summary-live.public.json';
import type { BackgroundAgentMessage } from '../useAgentMessages';
import { mergeReplaceHydrationMessages } from '../useChatHistory';
import {
  cleanStoreState,
  installActiveHarness,
  installBackgroundHarness,
  seedProcessingResponse,
} from './useAgentMessages-codex-tool-text-convergence.helpers';

interface Trace {
  route: 'serial' | 'parallel';
  threadId: string;
  api: ChatMessage;
  live: BackgroundAgentMessage[];
  replay: BackgroundAgentMessage[];
}
// Captured from the production provider parser → serial/parallel route → ResponseStreamRecords.
// An override consumes a fresh capture from f322-reply-output-route.test.js in this same test run.
const traces = (
  process.env.PROVIDER_SUMMARY_STREAM_OUTPUT
    ? JSON.parse(readFileSync(process.env.PROVIDER_SUMMARY_STREAM_OUTPUT, 'utf8'))
    : recorded
) as Trace[];

for (const mode of ['active', 'background'] as const) {
  describe(`${mode}: actual routed provider summary updates`, () => {
    const active = mode === 'active' ? installActiveHarness() : undefined;
    const background = mode === 'background' ? installBackgroundHarness() : undefined;
    for (const trace of traces)
      for (const delivery of ['live', 'replay'] as const) {
        it(`${trace.route}: ${delivery} shows a summary immediately, retains it through body increments, then cold-reads the same source`, () => {
          cleanStoreState(mode === 'active' ? trace.threadId : 'another-thread');
          active?.render();
          const turn = trace.api.extra!.stream!.turnInvocationId!;
          seedProcessingResponse(trace.threadId, trace.api.id, 'opus', turn);
          const events = trace[delivery].filter((event) => event.type === 'text');
          expect(events).toHaveLength(3);
          for (const [index, event] of events.entries()) {
            if (active) active.send(event);
            else background!.dispatchBg(event);
            const rows = useChatStore.getState().getThreadState(trace.threadId).messages;
            expect(rows).toHaveLength(1);
            expect(rows[0].content.trim()).toBe(index === 0 ? '' : '真实正文。');
            expect(rows[0].extra?.providerSummary?.content).toBe(index < 2 ? '开头摘要。' : '开头摘要。\n\n结尾摘要。');
            if (index !== 1) expect(event.content).toBe('');
            else expect(event.extra?.providerSummary).toBeUndefined();
          }
          const rows = useChatStore.getState().getThreadState(trace.threadId).messages;
          const cold = mergeReplaceHydrationMessages([trace.api], rows).messages;
          expect(cold[0].content).toBe('真实正文。');
          expect(cold[0].extra?.providerSummary).toEqual(trace.api.extra?.providerSummary);
        });
      }
  });
}
