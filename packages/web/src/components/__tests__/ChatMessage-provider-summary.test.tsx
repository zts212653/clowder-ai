import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doesAssistantMessageRenderBubble } from '../assistant-message-renderability';
import { resolveReplyThinking } from '../reply-layers/provider-summary';
import {
  installReplyLayersActEnvironment,
  ReplyLayersHarness,
  streamReply,
  tool,
  toolResult,
  uninstallReplyLayersActEnvironment,
} from './ChatMessage-reply-layers.harness';

const preference = vi.hoisted(() => ({ mode: 'whole' as 'whole' | 'record' }));
vi.mock('@/hooks/useProcessTalkPreference', () => ({ useProcessTalkPreference: () => preference }));

const summary = '这张车票用来预览主画面。\nI will check the source.\n第三行。\n完整摘要的结尾。';

function reply(
  content = '',
  overrides: Partial<Parameters<typeof streamReply>[0]> = {},
  summaryText: string | undefined = summary,
) {
  return streamReply({
    content,
    metadata: undefined,
    toolEvents: undefined,
    ...overrides,
    extra: {
      stream: { invocationId: 'parent', turnInvocationId: 'turn-1' },
      ...(summaryText
        ? {
            providerSummary: {
              v: 1,
              owner: { threadId: 'thread-1', catId: 'opus', turnInvocationId: 'turn-1' },
              content: summaryText,
            },
          }
        : {}),
      ...overrides.extra,
    },
  });
}

let harness: ReplyLayersHarness;
beforeAll(installReplyLayersActEnvironment);
afterAll(uninstallReplyLayersActEnvironment);
beforeEach(() => {
  preference.mode = 'whole';
  harness = new ReplyLayersHarness();
  harness.enableV2();
});
afterEach(() => harness.dispose());

describe('resolveReplyThinking', () => {
  it('merges identical, chunk-separated, subset, and distinct thinking/providerSummary cleanly', () => {
    expect(resolveReplyThinking(undefined, undefined)).toBeUndefined();
    expect(resolveReplyThinking('  ', '\n')).toBeUndefined();
    expect(resolveReplyThinking('单独思考', undefined)).toBe('单独思考');
    expect(resolveReplyThinking(undefined, '单独摘要')).toBe('单独摘要');
    expect(resolveReplyThinking('同一段话', '同一段话')).toBe('同一段话');
    expect(resolveReplyThinking('第一段\n\n---\n\n第二段', '第一段\n\n第二段')).toBe('第一段\n\n---\n\n第二段');
    expect(resolveReplyThinking('私密思考\n\n---\n\n摘要段一\n\n---\n\n摘要段二', '摘要段一\n\n摘要段二')).toBe(
      '私密思考\n\n---\n\n摘要段一\n\n---\n\n摘要段二',
    );
    expect(resolveReplyThinking('摘要段二', '摘要段一\n\n摘要段二')).toBe('摘要段一\n\n摘要段二');
    expect(resolveReplyThinking('私密推理', '公开思路')).toBe('私密推理\n\n---\n\n公开思路');
  });
});

it('a summary-only response without tools stays visible as one collapsed thinking row at the end, never a Summary block', () => {
  const message = reply();
  expect(doesAssistantMessageRenderBubble(message, { currentThreadId: 'thread-1' })).toBe(true);
  harness.render(JSON.parse(JSON.stringify(message)));

  expect(harness.q('provider-summary')).toBeNull();
  expect(harness.q('message-bubble')?.textContent).not.toContain('没有返回可显示内容');
  expect(harness.q('reply-record-toggle')).toBeNull();

  const thinkingRow = harness.q('reply-record-thinking');
  expect(thinkingRow).not.toBeNull();
  expect(thinkingRow?.getAttribute('data-thinking-placement')).toBe('standalone');
  expect(harness.q('reply-thinking-toggle')?.getAttribute('aria-expanded')).toBe('false');
  expect(harness.q('reply-thinking-content')).toBeNull();
  expect(harness.q('reply-thinking-preview')?.textContent).toContain('这张车票用来预览主画面。');

  harness.click('reply-thinking-toggle');
  expect(harness.q('reply-thinking-toggle')?.getAttribute('aria-expanded')).toBe('true');
  expect(harness.q('reply-thinking-content')?.textContent).toBe(summary);
  expect(message.content).toBe('');
});

for (const mode of ['whole', 'record'] as const) {
  it(`v2 puts providerSummary into the process fold as one collapsed thinking row with no duplicate regardless of processTalk=${mode}`, () => {
    preference.mode = mode;
    const message = reply('真实回答。', {
      thinking: summary,
      toolEvents: [tool('t1', 'Bash', JSON.stringify({ command: 'pnpm test' })), toolResult('t1', 'exit 0')],
      metadata: {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        usage: { durationMs: 131_000, costUsd: 0.32 },
      },
    });
    harness.render(message);

    // Body stays clean; no Summary block below body
    expect(harness.q('provider-summary')).toBeNull();
    expect(harness.q('message-bubble')?.textContent).toContain('真实回答。');
    // Collapsed inside process record, not duplicated at top level
    expect(harness.q('reply-record-thinking')).toBeNull();

    harness.click('reply-record-toggle');
    const thinkingRows = harness.container.querySelectorAll('[data-testid="reply-record-thinking"]');
    expect(thinkingRows).toHaveLength(1);
    expect(thinkingRows[0]?.getAttribute('data-thinking-placement')).toBe('record');
    expect(harness.q('reply-thinking-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expect(harness.q('reply-thinking-preview')?.textContent).toContain('这张车票用来预览主画面。');

    harness.click('reply-thinking-toggle');
    expect(harness.q('reply-thinking-content')?.textContent).toBe(summary);
    // Keep v2 shell tokens untouched (#7429)
    const contentEl = harness.q('reply-thinking-content') as HTMLElement | null;
    expect(contentEl?.style.color).toBe('var(--shell-body)');
  });

  it(`v2 places one standalone collapsed thinking row at the end when there are no tool calls (processTalk=${mode})`, () => {
    preference.mode = mode;
    const message = reply('直接回答，无需工具。', {
      thinking: summary,
      metadata: {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        usage: { durationMs: 4_000, costUsd: 0.05 },
      },
    });
    harness.render(message);

    expect(harness.q('provider-summary')).toBeNull();
    const thinkingRows = harness.container.querySelectorAll('[data-testid="reply-record-thinking"]');
    expect(thinkingRows).toHaveLength(1);
    expect(thinkingRows[0]?.getAttribute('data-thinking-placement')).toBe('standalone');
    expect(harness.q('reply-thinking-toggle')?.getAttribute('aria-expanded')).toBe('false');

    // Opening the metadata/duration record below does NOT duplicate the thinking row
    harness.click('reply-record-toggle');
    expect(harness.container.querySelectorAll('[data-testid="reply-record-thinking"]')).toHaveLength(1);
  });
}

it('a foreign thread or turn cannot lend its summary to another response', () => {
  const message = reply('真实回答。');
  if (message.extra?.providerSummary) {
    message.extra.providerSummary.owner.turnInvocationId = 'other-turn';
  }
  harness.render(message);
  expect(harness.q('provider-summary')).toBeNull();
  expect(harness.q('reply-record-thinking')).toBeNull();
  expect(harness.q('message-bubble')?.textContent).toContain('真实回答。');
});

for (const compact of [false, true]) {
  for (const mode of ['whole', 'record'] as const) {
    it(`classic/compact renders one collapsed ThinkingContent bar with inset tokens and no Summary block (compact=${compact}, mode=${mode})`, () => {
      preference.mode = mode;
      window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
      const withTools = reply('普通正文。', {
        thinking: summary,
        toolEvents: [tool('t1', 'Bash', JSON.stringify({ command: 'git status' })), toolResult('t1', 'clean')],
      });
      harness.renderTimeline([withTools], new Map(), { compact });

      expect(harness.q('provider-summary')).toBeNull();
      const thinkingBlocks = harness.container.querySelectorAll('[data-testid="thinking-content"]');
      expect(thinkingBlocks).toHaveLength(1);
      const toggle = harness.q('thinking-content-toggle') as HTMLElement | null;
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(toggle?.style.backgroundColor).toBe('var(--cat-msg-inset)');

      harness.click('thinking-content-toggle');
      const body = harness.q('thinking-content-body') as HTMLElement | null;
      expect(body?.style.color).toBe('var(--cat-msg-inset-text)');
      expect(body?.textContent).toContain('这张车票用来预览主画面。');

      // Opening CLI Output does not duplicate the summary inside it
      const cliBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('CLI Output'),
      );
      expect(cliBtn).toBeTruthy();
      harness.run(() => cliBtn?.click());
      expect(harness.q('provider-summary')).toBeNull();
    });
  }
}

it('classic without tools puts one collapsed ThinkingContent at the end without an empty CLI Output block', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const noTools = reply('直接回复。', { origin: 'callback' });
  harness.renderTimeline([noTools]);

  expect(harness.q('provider-summary')).toBeNull();
  expect(harness.q('message-bubble')?.textContent).toContain('直接回复。');
  expect(harness.container.textContent).not.toContain('CLI Output');
  expect(harness.container.querySelectorAll('[data-testid="thinking-content"]')).toHaveLength(1);
  expect(harness.q('thinking-content-toggle')?.getAttribute('aria-expanded')).toBe('false');

  harness.click('thinking-content-toggle');
  expect(harness.q('thinking-content-body')?.textContent).toContain('完整摘要的结尾。');
});

for (const compact of [false, true]) {
  for (const mode of ['whole', 'record'] as const) {
    it(`classic tool-less stream reply shows body directly with collapsed ThinkingContent below and no CLI Output (compact=${compact}, mode=${mode})`, () => {
      preference.mode = mode;
      window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
      const streamNoTools = reply('把思考默认折叠以后，正文直接露出来。', {
        origin: 'stream',
        toolEvents: [],
        thinking: summary,
      });
      harness.renderTimeline([streamNoTools], new Map(), { compact });

      expect(harness.q('provider-summary')).toBeNull();
      expect(harness.container.textContent).not.toContain('CLI Output');
      expect(harness.q('cli-output-body')).toBeNull();

      const bubble = harness.q('message-bubble');
      const bodyEl = bubble?.querySelector('.markdown-content');
      const thinkingEl = harness.q('thinking-content');
      expect(bodyEl?.textContent).toContain('把思考默认折叠以后，正文直接露出来。');
      expect(harness.container.querySelectorAll('[data-testid="thinking-content"]')).toHaveLength(1);
      expect(thinkingEl).not.toBeNull();
      expect(
        Boolean(bodyEl && thinkingEl && bodyEl.compareDocumentPosition(thinkingEl) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      expect(harness.q('thinking-content-toggle')?.getAttribute('aria-expanded')).toBe('false');

      harness.click('thinking-content-toggle');
      const thinkingBody = harness.q('thinking-content-body') as HTMLElement | null;
      expect(thinkingBody?.style.color).toBe('var(--cat-msg-inset-text)');
      expect(thinkingBody?.textContent).toContain('完整摘要的结尾。');
    });
  }
}

it('classic tool-less stream reply with only streamed thinking (no providerSummary) also renders body above collapsed ThinkingContent', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const streamThinkingOnly = reply(
    '只带 thinking 的无工具流式回复。',
    { origin: 'stream', toolEvents: [], thinking: '一段内部推理。' },
    '',
  );
  harness.renderTimeline([streamThinkingOnly]);

  expect(harness.container.textContent).not.toContain('CLI Output');
  const bubble = harness.q('message-bubble');
  const bodyEl = bubble?.querySelector('.markdown-content');
  const thinkingEl = harness.q('thinking-content');
  expect(bodyEl?.textContent).toContain('只带 thinking 的无工具流式回复。');
  expect(
    Boolean(bodyEl && thinkingEl && bodyEl.compareDocumentPosition(thinkingEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
});

it('classic tool-less stream reply preserves legacy stream split with empty cliStdout/speechContent (S1)', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const legacyEmptySplit = reply('BODY1', {
    origin: 'stream',
    toolEvents: [],
    thinking: summary,
    extra: {
      stream: { invocationId: 'parent', turnInvocationId: 'turn-1', cliStdout: '', speechContent: '' },
    },
  });
  harness.renderTimeline([legacyEmptySplit]);

  expect(harness.container.textContent).toContain('CLI Output');
  const cliBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('CLI Output'),
  );
  if (cliBtn && cliBtn.getAttribute('aria-expanded') === 'false') {
    harness.run(() => cliBtn.click());
  }
  expect(harness.container.textContent).toContain('BODY1');
});

it('classic tool-less stream reply preserves legacy stream split when cliStdout is empty and speechContent is cached (S2)', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const legacyCachedSpeech = reply('STREAMTXT', {
    origin: 'stream',
    toolEvents: [],
    thinking: summary,
    extra: {
      stream: { invocationId: 'parent', turnInvocationId: 'turn-1', cliStdout: '', speechContent: 'SPEECHTXT' },
    },
  });
  harness.renderTimeline([legacyCachedSpeech]);

  expect(harness.container.textContent).toContain('CLI Output');
  const cliBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('CLI Output'),
  );
  if (cliBtn && cliBtn.getAttribute('aria-expanded') === 'false') {
    harness.run(() => cliBtn.click());
  }
  expect(harness.container.textContent).toContain('STREAMTXT');
  expect(harness.container.textContent).not.toContain('SPEECHTXT');
});

it('classic streaming reply with legacy stream split does not leak speechContent inline when CLI Output is empty', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const streamingLegacy = reply('', {
    origin: 'stream',
    isStreaming: true,
    toolEvents: [],
    thinking: summary,
    extra: {
      stream: { invocationId: 'parent', turnInvocationId: 'turn-1', cliStdout: '', speechContent: 'STALE_SPEECH' },
    },
  });
  harness.renderTimeline([streamingLegacy]);

  expect(harness.q('thinking-content')).not.toBeNull();
  expect(harness.container.textContent).not.toContain('STALE_SPEECH');
  expect(harness.q('message-bubble')?.querySelector('span.animate-pulse')).toBeNull();
});

it('classic tool-less stream reply while streaming renders body, collapsed thinking, and pulse cursor below thinking without Thinking... placeholder', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const streamingWithBody = reply('流式正文进行中。', {
    origin: 'stream',
    isStreaming: true,
    toolEvents: [],
    thinking: summary,
  });
  harness.renderTimeline([streamingWithBody]);

  expect(harness.container.textContent).not.toContain('CLI Output');
  expect(harness.container.textContent).not.toContain('Thinking...');
  const bubble = harness.q('message-bubble');
  const bodyEl = bubble?.querySelector('.markdown-content');
  const thinkingEl = harness.q('thinking-content');
  const cursorEl = bubble?.querySelector('span.animate-pulse');
  expect(bodyEl?.textContent).toContain('流式正文进行中。');
  expect(thinkingEl).not.toBeNull();
  expect(cursorEl).not.toBeNull();
  expect(
    Boolean(bodyEl && thinkingEl && bodyEl.compareDocumentPosition(thinkingEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
  expect(
    Boolean(thinkingEl && cursorEl && thinkingEl.compareDocumentPosition(cursorEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
});

it('classic tool-less stream reply while streaming with thinking only suppresses Thinking... placeholder and shows pulse cursor below thinking', () => {
  window.localStorage.setItem('cat-cafe:shell-presentation', 'classic');
  const streamingThinkingOnly = reply('', {
    origin: 'stream',
    isStreaming: true,
    toolEvents: [],
    thinking: summary,
  });
  harness.renderTimeline([streamingThinkingOnly]);

  expect(harness.container.textContent).not.toContain('CLI Output');
  expect(harness.container.textContent).not.toContain('Thinking...');
  const bubble = harness.q('message-bubble');
  const thinkingEl = harness.q('thinking-content');
  const cursorEl = bubble?.querySelector('span.animate-pulse');
  expect(thinkingEl).not.toBeNull();
  expect(cursorEl).not.toBeNull();
  expect(
    Boolean(thinkingEl && cursorEl && thinkingEl.compareDocumentPosition(cursorEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
});
