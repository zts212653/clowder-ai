import { sanitizeWatcherProfileCardMessage } from '../../../approval-hub/watcher-profile-card-redaction.js';
import type { StoredMessage } from './ports/MessageStore.js';

/** The exact message inputs consumed by memory indexing, after ordinary thread visibility and limit. */
export interface MessageEvidenceProjection {
  id: string;
  content: string;
  catId?: NonNullable<StoredMessage['catId']>;
  threadId: string;
  timestamp: number;
  contentBlocks?: readonly unknown[];
  richBlocks?: readonly unknown[];
}

export function projectMessageEvidence(messages: readonly StoredMessage[]): MessageEvidenceProjection[] {
  return messages
    .filter((message) => message.origin !== 'briefing')
    .map((message) => {
      const sanitized = sanitizeWatcherProfileCardMessage(message);
      return {
        id: message.id,
        content: sanitized.content,
        catId: message.catId ?? undefined,
        threadId: message.threadId,
        timestamp: message.timestamp,
        contentBlocks: message.contentBlocks,
        richBlocks: sanitized.richBlocks ?? message.extra?.rich?.blocks,
      };
    });
}
