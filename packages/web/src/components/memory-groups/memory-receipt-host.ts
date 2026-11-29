import type { RichBlock } from '@cat-cafe/shared';
import type { ChatMessage } from '@/stores/chat-types';
import { doesAssistantMessageRenderBubble } from '../assistant-message-renderability';
import { messageRendersNothing } from '../message-render-visibility';
import { projectTargetReply } from '../target-response-projection';

/** Blocks that only show something; a reply carrying any other block (a card, a choice, a proposal) is not plain. */
const DISPLAY_BLOCKS: ReadonlySet<RichBlock['kind']> = new Set([
  'diff',
  'checklist',
  'media_gallery',
  'audio',
  'file',
  'html_widget',
]);

/**
 * Whether a classic reply can carry its turn's folded memory receipts (You 11-27, option A): an ordinary cat
 * bubble that already shows words. Anything else keeps the receipts in place: a reply that has not said anything yet
 * (a tool call opens it before its first words), one the row draws as something other than a plain bubble (a target
 * reply frame, a cloud carrier, a watcher nudge, a cross-thread letter), or one carrying a card, a choice or a
 * proposal, whose own actions must not sit next to a fold. Same rule as the PDL chat's `kind === 'cat' && !ownerCard`,
 * read off what the classic row actually draws.
 */
export function canHostMemoryFold(
  message: ChatMessage,
  timeline: readonly ChatMessage[],
  currentThreadId?: string,
): boolean {
  if (message.type !== 'assistant' || !message.catId || message.sendAttempt) return false;
  if (message.extra?.watcher || message.extra?.crossPost) return false;
  if (!(message.extra?.stream?.speechContent ?? message.content ?? '').trim()) return false;
  if ((message.extra?.rich?.blocks ?? []).some((block) => !DISPLAY_BLOCKS.has(block.kind))) return false;
  if (messageRendersNothing(message, timeline, { currentThreadId })) return false;
  if (projectTargetReply(message, timeline)?.showFrame) return false;
  return doesAssistantMessageRenderBubble(message, { currentThreadId });
}
