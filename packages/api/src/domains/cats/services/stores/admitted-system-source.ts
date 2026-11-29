import { isSelectableManagedHoldConnectorSource } from '@cat-cafe/shared';
import { readApprovalDecisionReceipt } from './host-message-policy.js';
import { messageFrom } from './message-from.js';
import type { StoredMessage } from './ports/MessageStore.js';
import type { Thread } from './ports/ThreadStore.js';
import { isReadableSchedulerWork } from './readable-scheduler-work.js';
import { isAgentReadableManagedHoldMessage, isTimelinePublished, SYSTEM_USER_IDS } from './visibility.js';

export function isWithdrawnMessageSource(message: StoredMessage): boolean {
  return Boolean(
    message.deletedAt ||
      message.recall ||
      message._tombstone ||
      // A member response retains its published terminal surface when execution stops.
      // Cancellation withdraws queued source work, not that response's provenance.
      (message.deliveryStatus === 'canceled' &&
        (message.lifecycle?.kind !== 'response' || messageFrom(message).kind !== 'agent')) ||
      message.origin === 'briefing',
  );
}

/** Read admission and wake admission are separate from public reply-parent eligibility. */
export function isAdmittedSystemSource(
  message: StoredMessage,
  context: {
    userId: string;
    thread: Pick<Thread, 'id' | 'createdBy' | 'deletedAt'> | null | undefined;
    catId?: string;
    purpose: 'read' | 'invocation_source';
  },
): boolean {
  const { userId, thread, catId, purpose } = context;
  if (isWithdrawnMessageSource(message)) return false;
  const from = messageFrom(message);
  if (from.kind !== 'system') return true;
  if (!userId || SYSTEM_USER_IDS.has(userId) || message.userId !== userId || message.sourceParseFailure) return false;
  const ownedThread = thread?.id === message.threadId && thread.createdBy === userId && !thread.deletedAt;
  // Existing hold reads are owner-bound even for legacy receipts without a Thread row.
  if (isAgentReadableManagedHoldMessage(message))
    return purpose === 'read' || Boolean(ownedThread && isSelectableManagedHoldConnectorSource(message.source));
  if (!ownedThread) return false;
  if (isReadableSchedulerWork(message, userId, thread, purpose === 'invocation_source' ? catId : undefined))
    return true;
  if (!isTimelinePublished(message) || message.extra?.scheduler?.hiddenTrigger === true) return false;
  if (from.service === 'watcher-panel' && message.source?.connector === 'watcher-panel')
    return Boolean(
      catId &&
        message.mentions.includes(catId as (typeof message.mentions)[number]) &&
        message.extra?.targetCats?.includes(catId as (typeof message.mentions)[number]),
    );
  if (purpose === 'read') {
    const receipt = readApprovalDecisionReceipt(message);
    return receipt?.approvalCardRef.threadId === message.threadId;
  }
  return false;
}
