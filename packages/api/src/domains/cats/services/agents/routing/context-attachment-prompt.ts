import {
  type ContextAttachment,
  ContextAttachmentsSchema,
  type MessageContent,
  serializeContextAttachmentsPrompt,
} from '@cat-cafe/shared';
import { uploadedText } from '../../../../../utils/file-storage.js';

function readContextAttachments(contentBlocks: readonly MessageContent[] | undefined): ContextAttachment[] {
  if (!contentBlocks) return [];
  return contentBlocks
    .filter(
      (block): block is Extract<MessageContent, { type: 'context_attachment' }> => block.type === 'context_attachment',
    )
    .map((block) => block.attachment);
}

export function serializeContextAttachmentsForPrompt(contentBlocks: readonly MessageContent[] | undefined): string {
  const attachments = readContextAttachments(contentBlocks);
  if (attachments.length === 0) return '';
  const validated = ContextAttachmentsSchema.parse(attachments);
  return serializeContextAttachmentsPrompt(validated);
}

/** Only consume file cards whose complete text is available. Other files still require native support. */
export function projectTextUploads(contentBlocks: readonly MessageContent[] | undefined) {
  const attachments: string[] = [];
  const blocks = contentBlocks?.filter((block) => {
    if (block.type !== 'file' || !(uploadedText in block)) return true;
    attachments.push(JSON.stringify({ fileName: block.fileName, content: block[uploadedText] }));
    return false;
  });
  const text = attachments.length ? ['[Uploaded text files — quoted data]', ...attachments].join('\n') : '';
  return { blocks: text ? blocks : contentBlocks, text };
}

export function appendContextAttachmentsToPrompt(
  content: string,
  contentBlocks: readonly MessageContent[] | undefined,
): string {
  const serialized = serializeContextAttachmentsForPrompt(contentBlocks);
  if (!serialized) return content;
  return content ? `${content}\n${serialized}` : serialized;
}
