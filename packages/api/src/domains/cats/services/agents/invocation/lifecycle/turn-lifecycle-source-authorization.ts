import { createCatId } from '@cat-cafe/shared';
import type {
  LifecycleHookBinding,
  LifecycleHookPayload,
} from '../../../../../plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import type { LifecyclePresentationPermit } from '../../../../../plugin/declared/lifecycle/lifecycle-provider-presentation.js';
import {
  type ConversationSourceReaders,
  readConversationSourceMessage,
} from '../../../session/source/conversation-source-access.js';
import { DEFAULT_THREAD_ID } from '../../../stores/ports/ThreadStore.js';

export const LIFECYCLE_TRIGGER_CHAR_LIMIT = 12_000;

export function createLifecycleSourceAuthorization(
  options: ConversationSourceReaders & {
    ownerUserId: string;
    allowsTranscript(pluginInstanceId: string, ownerUserId: string, threadId: string): Promise<boolean>;
  },
) {
  return async (
    payload: LifecycleHookPayload,
    binding: LifecycleHookBinding,
    signal: AbortSignal,
    permit?: LifecyclePresentationPermit,
  ): Promise<boolean> => {
    const { ownerUserId, catId, threadId } = payload;
    if (ownerUserId !== options.ownerUserId) return false;
    const thread = await options.threadStore.get(threadId);
    if (
      !thread ||
      thread.deletedAt ||
      (thread.createdBy !== ownerUserId && (threadId !== DEFAULT_THREAD_ID || thread.createdBy !== 'system'))
    )
      return false;
    if ('phase' in payload) {
      return (
        !!binding.providerPresentation &&
        permit?.phase === payload.phase &&
        permit.attemptRef === payload.attemptRef &&
        options.allowsTranscript(binding.pluginInstanceId, ownerUserId, threadId)
      );
    }
    if (
      'presentation' in payload &&
      payload.presentation &&
      (!binding.providerPresentation ||
        permit?.phase !== 'prepare_presentation' ||
        permit.attemptRef !== payload.presentation.attemptRef)
    )
      return false;
    const messageId =
      'triggerMessage' in payload
        ? payload.triggerMessage.id
        : 'userMessageRef' in payload
          ? payload.userMessageRef
          : undefined;
    if (!messageId) return true;
    if (!(await options.allowsTranscript(binding.pluginInstanceId, ownerUserId, threadId))) return false;
    const source = await readConversationSourceMessage(
      options,
      { userId: ownerUserId, viewer: { type: 'cat', catId: createCatId(catId) }, publicReply: true, signal },
      { threadId, messageId },
    );
    return (
      source !== null &&
      (!('triggerMessage' in payload) ||
        source.content.slice(0, LIFECYCLE_TRIGGER_CHAR_LIMIT) === payload.triggerMessage.text)
    );
  };
}
