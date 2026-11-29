import {
  getLifecycleAppendOutcome,
  type LifecycleDispatchRef,
  type LifecycleMessageMetadata,
  type LifecycleStoredMessageMetadata,
} from '@cat-cafe/shared';

export type ResponseLifecycleStatus = Extract<LifecycleStoredMessageMetadata, { kind: 'response' }>['status'];
export type AppendTurnState = 'running' | 'ended' | 'interrupted' | 'awaiting_completion';

export function isUnconfirmedAppend(
  ref: LifecycleDispatchRef | undefined,
  metadata?: LifecycleMessageMetadata,
): boolean {
  return getLifecycleAppendOutcome(ref, metadata) === 'unknown';
}

function formatReceiptTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const part = (value: number) => String(value).padStart(2, '0');
  return `${part(date.getMonth() + 1)}/${part(date.getDate())} ${part(date.getHours())}:${part(date.getMinutes())}:${part(date.getSeconds())}`;
}

const APPEND_TURN_TEXT: Record<AppendTurnState, string> = {
  running: '本轮进行中',
  ended: '本轮已结束',
  interrupted: '未完成',
  awaiting_completion: '完成待确认',
};

const INTERRUPTED_RESPONSE_STATUSES: ReadonlySet<ResponseLifecycleStatus> = new Set([
  'failed',
  'canceled',
  'interrupted',
]);

function resolveAppendTurnState(
  ref: LifecycleDispatchRef,
  running: boolean,
  metadata: LifecycleMessageMetadata | undefined,
  responseStatus: ResponseLifecycleStatus | undefined,
): AppendTurnState {
  if (getLifecycleAppendOutcome(ref, metadata) === 'incomplete') return 'interrupted';
  if (ref.appendDelivery?.requiresCompletion && ref.appendAcceptance === 'accepted') return 'ended';
  if (running || responseStatus === 'processing') return 'running';
  if (responseStatus !== undefined && INTERRUPTED_RESPONSE_STATUSES.has(responseStatus)) return 'interrupted';
  if (!ref.appendDelivery?.requiresCompletion && responseStatus === 'completed') return 'ended';
  return 'awaiting_completion';
}

/** Status/time belongs to the exact dispatch; names and content belong to each view. */
export function dispatchReceiptDisplay(
  ref: LifecycleDispatchRef | undefined,
  running: boolean,
  metadata?: LifecycleMessageMetadata,
  responseStatus?: ResponseLifecycleStatus,
) {
  if (!ref) return { state: 'unknown' as const, timestamp: undefined, time: undefined, pulse: false };
  const receipt = ref?.inputRead;
  if (receipt?.status === 'read') {
    const timestamp = formatReceiptTimestamp(receipt.at);
    // Read means the input entered the model's turn, not that the cat has answered it yet.
    const turn = resolveAppendTurnState(ref, running, metadata, responseStatus);
    return { state: 'read' as const, timestamp, time: timestamp.slice(6, 11), pulse: false, turn };
  }
  const timestamp =
    typeof ref?.dispatchedAt === 'number' && Number.isFinite(ref.dispatchedAt)
      ? formatReceiptTimestamp(ref.dispatchedAt)
      : undefined;
  const appendOutcome = getLifecycleAppendOutcome(ref, metadata);
  if (appendOutcome === 'not_accepted') return { state: 'not_accepted' as const, timestamp, pulse: false };
  if (appendOutcome === 'incomplete') return { state: 'incomplete' as const, timestamp, pulse: false };
  if (isUnconfirmedAppend(ref, metadata)) {
    const failure = metadata?.appendFailures?.find(
      (candidate) => candidate.targetId === ref.targetId && candidate.responseMessageId === ref.statusMessageId,
    );
    return {
      state: failure?.checkedAt === undefined ? ('checking_delivery' as const) : ('unconfirmed_delivery' as const),
      timestamp,
      pulse: false,
    };
  }
  if (!receipt) return { state: 'unavailable' as const, timestamp, pulse: false };
  const ownTurnCompleted = Boolean(ref.appendDelivery?.requiresCompletion && ref.appendAcceptance === 'accepted');
  const active = running && !ownTurnCompleted;
  return { state: active ? ('pending' as const) : ('unconfirmed' as const), timestamp, pulse: active };
}

/** Reading is independent of reply progress; only the exact dispatch can prove it. */
export function dispatchReadText(receipt: ReturnType<typeof dispatchReceiptDisplay>, includeDelivery = false): string {
  switch (receipt.state) {
    case 'not_accepted':
      return '未接收';
    case 'incomplete':
      return '追加未完成';
    case 'checking_delivery':
      return '正在核对收到没…';
    case 'unconfirmed_delivery':
      return '已送出，没确认收到';
    case 'read':
      return `已送达 ${receipt.time} · ${APPEND_TURN_TEXT[receipt.turn]}`;
    case 'pending':
      return `${includeDelivery ? '已收到，' : ''}等读取确认`;
    case 'unconfirmed':
      return `${includeDelivery ? '已收到，' : ''}没确认读到`;
    case 'unavailable':
      return `${includeDelivery ? '已收到，' : ''}读没读查不到`;
    default:
      return '状态待核对';
  }
}

export function dispatchReadSummary(receipts: readonly ReturnType<typeof dispatchReceiptDisplay>[]): string {
  if (receipts.length > 0 && receipts.every((receipt) => receipt.state === 'read')) return '全部已送达';
  return [
    ['not_accepted', '未接收'],
    ['incomplete', '追加未完成'],
    ['read', '已送达'],
    ['pending', '等读取确认'],
    ['unconfirmed', '没确认读到'],
    ['unconfirmed_delivery', '没确认收到'],
    ['checking_delivery', '正在核对收到没'],
    ['unavailable', '读没读查不到'],
    ['unknown', '状态待核对'],
  ]
    .flatMap(([state, label]) => {
      const count = receipts.filter((receipt) => receipt.state === state).length;
      return count ? [`${count} 条${label}`] : [];
    })
    .join(' · ');
}

export function dispatchReceiptLabel(
  receipt: ReturnType<typeof dispatchReceiptDisplay>,
  name: string,
  view: 'recipient' | 'appended_source',
): string {
  if (receipt.state === 'not_accepted') return `${name} · 未并进上一轮（未接收）`;
  if (receipt.state === 'incomplete') return `${name} · 追加未完成`;
  if (view === 'appended_source') return `${name} · ${dispatchReadText(receipt, true)}`;
  if (receipt.state === 'unknown') return `${name} · 状态待核对`;
  if (receipt.state === 'unconfirmed_delivery') return `${name} · 已送出，没确认收到`;
  if (receipt.state === 'checking_delivery') return `正在核对 ${name} 收到没…`;
  const read = receipt.state === 'read';
  const status = read ? `已读 ${name}` : `已投递 ${name}`;
  const unconfirmed = receipt.state === 'unconfirmed' ? '（未确认读取）' : '';
  const time = receipt.timestamp === undefined ? '' : ` · ${receipt.timestamp}`;
  return `${status}${unconfirmed}${time}`;
}
