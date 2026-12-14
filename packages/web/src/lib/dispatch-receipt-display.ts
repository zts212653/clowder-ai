import { getLifecycleAppendOutcome, type LifecycleDispatchRef, type LifecycleMessageMetadata } from '@cat-cafe/shared';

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

type DispatchReceipt = {
  state: keyof typeof receiptLabels;
  timestamp?: string;
  time?: string;
  pulse: boolean;
};

/** Status/time belongs to the exact dispatch; names and content belong to each view. */
export function dispatchReceiptDisplay(
  ref: LifecycleDispatchRef | undefined,
  running: boolean,
  metadata?: LifecycleMessageMetadata,
): DispatchReceipt {
  if (!ref) return { state: 'unknown', timestamp: undefined, time: undefined, pulse: false };
  const receipt = ref?.inputRead;
  if (receipt?.status === 'read') {
    const timestamp = formatReceiptTimestamp(receipt.at);
    return { state: 'read', timestamp, time: timestamp.slice(6, 11), pulse: false };
  }
  const timestamp =
    typeof ref?.dispatchedAt === 'number' && Number.isFinite(ref.dispatchedAt)
      ? formatReceiptTimestamp(ref.dispatchedAt)
      : undefined;
  const appendOutcome = getLifecycleAppendOutcome(ref, metadata);
  if (appendOutcome === 'not_accepted') return { state: 'not_accepted', timestamp, pulse: false };
  if (appendOutcome === 'incomplete') return { state: 'incomplete', timestamp, pulse: false };
  if (isUnconfirmedAppend(ref, metadata)) {
    const failure = metadata?.appendFailures?.find(
      (candidate) => candidate.targetId === ref.targetId && candidate.responseMessageId === ref.statusMessageId,
    );
    return {
      state: failure?.checkedAt === undefined ? 'checking_delivery' : 'unconfirmed_delivery',
      timestamp,
      pulse: false,
    };
  }
  if (!receipt) return { state: 'unavailable', timestamp, pulse: false };
  return { state: running ? 'pending' : 'unconfirmed', timestamp, pulse: running };
}

/** Reading is independent of reply progress; only the exact dispatch can prove it. */
const receiptLabels = {
  not_accepted: { zh: '未接收', en: 'Not received' },
  incomplete: { zh: '追加未完成', en: 'Append incomplete' },
  read: { zh: '已读', en: 'Read' },
  pending: { zh: '等读取确认', en: 'Awaiting read confirmation' },
  unconfirmed: { zh: '没确认读到', en: 'Read not confirmed' },
  unconfirmed_delivery: { zh: '没确认收到', en: 'Receipt not confirmed' },
  checking_delivery: { zh: '正在核对收到没', en: 'Checking receipt' },
  unavailable: { zh: '读没读查不到', en: 'Read status unavailable' },
  unknown: { zh: '状态待核对', en: 'Status pending verification' },
} as const;

export function dispatchReadText(
  receipt: ReturnType<typeof dispatchReceiptDisplay>,
  includeDelivery = false,
  language: 'zh' | 'en' = 'zh',
): string {
  const label = receiptLabels[receipt.state][language];
  switch (receipt.state) {
    case 'checking_delivery':
      return `${label}…`;
    case 'unconfirmed_delivery':
      return language === 'zh' ? '已送出，没确认收到' : 'Sent, receipt not confirmed';
    case 'read':
      return `${label} ${receipt.time}`;
    case 'pending':
    case 'unconfirmed':
    case 'unavailable':
      if (!includeDelivery) return label;
      return language === 'zh' ? `已收到，${label}` : `Received, ${label.toLowerCase()}`;
    default:
      return label;
  }
}

export function dispatchReadSummary(
  receipts: readonly ReturnType<typeof dispatchReceiptDisplay>[],
  language: 'zh' | 'en' = 'zh',
): string {
  if (receipts.length > 0 && receipts.every((receipt) => receipt.state === 'read'))
    return language === 'zh' ? '全部已读' : 'All read';
  return Object.entries(receiptLabels)
    .flatMap(([state, labels]) => {
      const count = receipts.filter((receipt) => receipt.state === state).length;
      if (!count) return [];
      return [language === 'zh' ? `${count} 条${labels.zh}` : `${count} ${labels.en.toLowerCase()}`];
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
