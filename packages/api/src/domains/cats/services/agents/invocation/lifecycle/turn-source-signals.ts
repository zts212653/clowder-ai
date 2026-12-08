import { messageFrom } from '../../../stores/message-from.js';
import type { StoredMessage } from '../../../stores/ports/MessageStore.js';

export interface BoundAsrPersonMemoryScene {
  readonly scene: unknown;
  readonly source: {
    readonly kind: 'message';
    readonly threadId: string;
    /** Transport scope when a system clerk acts on the Owner source in another thread. */
    readonly presentationThreadId?: string;
    readonly sourceMessageId: string;
    readonly authorUserId: string;
    readonly authorRole: 'owner';
    readonly visibility: 'verified_live_owner_message';
  };
}

/**
 * Bind server-written, data-only scenes to their exact persisted source message.
 */
export function bindOwnerSourceScenes(
  message: StoredMessage,
  scope: { readonly ownerUserId: string; readonly threadId: string },
): readonly BoundAsrPersonMemoryScene[] {
  if (
    message.userId !== scope.ownerUserId ||
    message.threadId !== scope.threadId ||
    messageFrom(message).kind !== 'user' ||
    message.deletedAt !== undefined ||
    message._tombstone ||
    message.extra?.meetingArtifact?.trust !== 'untrusted_external' ||
    message.extra.meetingArtifact.instructionPolicy !== 'data_only'
  ) {
    return [];
  }
  return (message.extra.dynamicSceneEntries ?? []).map((scene) => ({
    scene,
    source: {
      kind: 'message',
      threadId: message.threadId,
      sourceMessageId: message.id,
      authorUserId: message.userId,
      authorRole: 'owner',
      visibility: 'verified_live_owner_message',
    } as const,
  }));
}
