import { readProviderSummary } from '@cat-cafe/shared';
import type { ChatMessage } from '@/stores/chat-types';

const THINKING_SEPARATOR = '\n\n---\n\n';

function normalizeThinkingText(value: string | undefined): string {
  return value ? value.replace(/\r\n/g, '\n').trim() : '';
}

function collapseThinkingSeparator(value: string): string {
  return value.replace(/\n{2,}---\n{2,}/g, '\n\n');
}

function splitParagraphs(value: string): string[] {
  return value
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '---');
}

/**
 * Merge streamed thinking and provider-annotated thinking summary into one canonical
 * thinking string without duplicating identical or overlapping blocks.
 */
export function resolveReplyThinking(thinking?: string, providerSummary?: string): string | undefined {
  const normalizedThinking = normalizeThinkingText(thinking);
  const normalizedSummary = normalizeThinkingText(providerSummary);
  if (!normalizedThinking) return normalizedSummary || undefined;
  if (!normalizedSummary) return normalizedThinking;

  const thinkingCollapsed = collapseThinkingSeparator(normalizedThinking);
  if (
    normalizedThinking === normalizedSummary ||
    thinkingCollapsed === normalizedSummary ||
    normalizedThinking.includes(normalizedSummary) ||
    thinkingCollapsed.includes(normalizedSummary)
  ) {
    return normalizedThinking;
  }

  if (normalizedSummary.includes(normalizedThinking) || normalizedSummary.includes(thinkingCollapsed)) {
    return normalizedSummary;
  }

  const summaryParts = splitParagraphs(normalizedSummary);
  const missingSummaryParts = summaryParts.filter((part) => !normalizedThinking.includes(part));
  if (missingSummaryParts.length === 0) {
    return normalizedThinking;
  }

  const thinkingParts = splitParagraphs(normalizedThinking);
  if (thinkingParts.every((part) => normalizedSummary.includes(part))) {
    return normalizedSummary;
  }

  return `${normalizedThinking}${THINKING_SEPARATOR}${missingSummaryParts.join('\n\n')}`;
}

export function messageProviderSummary(message: ChatMessage, threadId?: string) {
  const summary = message.extra?.providerSummary;
  if (!summary) return undefined;
  return readProviderSummary(summary, {
    threadId: threadId ?? summary.owner.threadId,
    catId: message.catId ?? '',
    turnInvocationId:
      message.lifecycle?.kind === 'response'
        ? message.lifecycle.invocationId
        : (message.extra?.stream?.turnInvocationId ?? message.extra?.stream?.invocationId ?? ''),
  });
}
