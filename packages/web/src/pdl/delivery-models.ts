import type { LifecycleActiveRun } from '@cat-cafe/shared';
import { cloudDispatchReceipt, isNativeCloudTarget } from '@/components/cloud-dispatch-receipt';
import {
  appendedInputReadDisplay,
  projectAppendedInputReceipts,
  projectMessageDispatchAvatars,
} from '@/components/message-dispatch-projection';
import { dispatchReadSummary, dispatchReadText, dispatchReceiptDisplay } from '@/lib/dispatch-receipt-display';
import type { ChatMessage } from '@/stores/chat-types';

/** Read evidence and reply progress remain separate, as in the existing lifecycle projection. */
export function deliveryView(
  message: ChatMessage,
  timeline: ChatMessage[],
  runs: readonly LifecycleActiveRun[],
  threadId: string,
) {
  return projectMessageDispatchAvatars(message, timeline, runs).map((projection) => {
    const ref = message.lifecycle!.dispatchRefs!.find((r) => r.targetId === projection.targetId)!;
    const read = dispatchReceiptDisplay(ref, projection.phase === 'processing', message.lifecycle);
    if (isNativeCloudTarget(projection.targetId)) {
      const receipt = cloudDispatchReceipt(message, projection.targetId, timeline)?.receipt;
      return {
        cloud: true,
        canRepeat: false,
        who: projection.targetId,
        processing: projection.phase === 'processing',
        state: receipt
          ? { sent: 'delivered', failed: 'failed', unknown: 'unknown' }[receipt.status]
          : projection.phase === 'processing'
            ? 'checking'
            : 'unknown',
        time: read.time,
        detail:
          receipt?.status === 'failed' && receipt.failure
            ? [receipt.failure.errorCode, receipt.failure.nextAction]
            : [],
        mid: '',
        open: { act: 'cafeDelivery', args: { threadId, sourceMessageId: message.id } },
      };
    }
    const response = timeline.find((m) => m.id === projection.statusMessageId);
    const lifecycle = response?.lifecycle;
    const responseStates = {
      processing: undefined,
      completed:
        response?.content.trim() || response?.contentBlocks?.length || response?.extra?.rich?.blocks?.length
          ? 'response_replied'
          : 'response_empty',
      failed: 'response_failed',
      canceled: 'response_stopped',
      interrupted: 'response_stopped',
    } as const;
    return {
      cloud: false,
      canRepeat: read.state === 'unconfirmed_delivery',
      who: projection.targetId,
      processing: projection.phase === 'processing',
      state:
        lifecycle?.kind === 'delivery_failure'
          ? 'failed'
          : read.state === 'read'
            ? 'read'
            : read.state === 'pending'
              ? 'busy'
              : read.state === 'unknown'
                ? 'unknown'
                : read.state === 'checking_delivery'
                  ? 'checking'
                  : read.state === 'unconfirmed_delivery'
                    ? 'unconfirmed'
                    : 'delivered',
      responseState:
        projection.phase === 'settled' && lifecycle?.kind === 'response' ? responseStates[lifecycle.status] : undefined,
      time: read.time,
      detail: [],
      mid: projection.statusMessageId ?? '',
      open:
        response?.lifecycle?.kind === 'response'
          ? { act: 'msgJump', args: { t: threadId, mid: response.id } }
          : { act: 'cafeDelivery', args: { threadId, sourceMessageId: message.id } },
    };
  });
}

export function supplementView(
  response: ChatMessage,
  timeline: ChatMessage[],
  memberName: (id: string) => string,
  userName: string,
  generation?: { messageIds: string[]; complete: boolean },
  language: 'zh' | 'en' = 'zh',
) {
  const appended = projectAppendedInputReceipts(response, timeline);
  const byId = new Map(appended.map((source) => [source.id, appendedInputReadDisplay(source, response)]));
  const generationIds = generation?.complete ? generation.messageIds : [];
  const ids = [...new Set([...byId.keys(), ...generationIds])];
  if (!ids.length) return null;
  const unknown = dispatchReceiptDisplay(undefined, false);
  const reads = ids.map((mid) => byId.get(mid) ?? unknown);
  return {
    key: `${response.id}:supp`,
    count: ids.length,
    status: reads.map((read) => read.state),
    summary: dispatchReadSummary(reads, language),
    items: ids.map((mid, index) => {
      const source = timeline.find((message) => message.id === mid);
      const read = reads[index]!;
      const catId = source?.from?.kind === 'agent' ? source.from.catId : source?.catId;
      const user = source?.from?.kind === 'user' || source?.type === 'user';
      return {
        key: mid,
        mid,
        who: catId ?? (user ? 'me' : (source?.from ?? '')),
        name: catId ? memberName(catId) : user ? userName : (source?.source?.label ?? ''),
        text: source && !source.extra?.recall ? source.content : '',
        recalled: !!source?.extra?.recall,
        unknown: !source,
        state: read.state,
        read: read.state === 'read',
        statusText: dispatchReadText(read, true, language),
      };
    }),
  };
}
