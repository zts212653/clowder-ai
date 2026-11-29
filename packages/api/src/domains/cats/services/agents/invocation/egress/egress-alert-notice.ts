import { catRegistry, createCatId, formatEgressBytes } from '@cat-cafe/shared';
import type { IMessageStore } from '../../../stores/ports/MessageStore.js';
import type { EgressAlertEvent } from './InvocationEgressMeter.js';

interface NoticeSocket {
  broadcastToRoom(room: string, event: string, data: unknown): void;
}

export function egressAlertNoticeContent(event: EgressAlertEvent): string {
  const name = catRegistry.tryGet(createCatId(event.catId))?.config.displayName || event.catId;
  const sent = formatEgressBytes(event.alert.txBytes);
  const recent =
    event.alert.reason === 'burst' && event.burstTxBytes < event.alert.txBytes
      ? `，其中最近 5 分钟传了 ${formatEgressBytes(event.burstTxBytes)}`
      : event.alert.reason === 'burst'
        ? '，都是最近 5 分钟传的'
        : '';
  const usual = event.typicalTxBytes !== undefined ? `（平时一轮约 ${formatEgressBytes(event.typicalTxBytes)}）` : '';
  return `${name} 这一轮已经往外传了 ${sent}${recent}${usual}。要停就点停止。`;
}

/**
 * F325: one system notice in the turn's own thread, at most once per turn (idempotency key). It names
 * no one and wakes no cat; You reads it, the cats' behaviour does not change.
 */
export function createEgressAlertNotifier(deps: { messageStore: IMessageStore; socketManager?: NoticeSocket }) {
  return async (event: EgressAlertEvent): Promise<void> => {
    const stored = await deps.messageStore.append({
      from: { kind: 'system', service: 'egress-meter' },
      userId: 'system',
      threadId: event.threadId,
      content: egressAlertNoticeContent(event),
      mentions: [],
      timestamp: Date.now(),
      idempotencyKey: `egress-alert:${event.invocationId}`,
      source: {
        connector: 'egress-alert',
        label: '传出提醒',
        icon: '⚠️',
        meta: { presentation: 'system_notice', noticeTone: 'warning', invocationId: event.invocationId },
      },
    });
    deps.socketManager?.broadcastToRoom(`thread:${event.threadId}`, 'connector_message', {
      threadId: event.threadId,
      message: {
        id: stored.id,
        from: stored.from,
        type: 'connector',
        content: stored.content,
        source: stored.source,
        timestamp: stored.timestamp,
      },
    });
  };
}
