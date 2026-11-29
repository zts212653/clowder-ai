import type { ChatMessage } from '@/stores/chat-types';

/** Summarize the same normalized public blocks shown by ContentBlocks; quoted words are not the user's comment. */
export function appendedInputText(source: Pick<ChatMessage, 'content' | 'contentBlocks'>): string {
  const body =
    source.content.trim() ||
    source.contentBlocks
      ?.flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim();
  const quotes =
    source.contentBlocks
      ?.flatMap((block) => {
        if (block.type !== 'context_attachment' || block.attachment.kind !== 'quote') return [];
        const { text, comment } = block.attachment;
        return [
          [comment?.trim() ? `批注：${comment.trim()}` : '', text.trim() ? `引用：${text.trim()}` : '']
            .filter(Boolean)
            .join('\n'),
        ];
      })
      .filter(Boolean) ?? [];
  return [body, ...quotes].filter(Boolean).join('\n\n') || '（无文字内容）';
}
