import type { CatId, ConnectorSource, MessageFrom } from '@cat-cafe/shared';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';

/** Public authorship is separate from the immutable requester in the approval envelope. */
export function approvalCardOrigin(
  requesterCatId: CatId,
  anonymousWatcher = false,
): { from: MessageFrom; source?: ConnectorSource } {
  return anonymousWatcher
    ? {
        from: { kind: 'system', service: 'watcher-panel' },
        source: { connector: 'watcher-panel', label: '守望猫', icon: 'watcher' },
      }
    : { from: { kind: 'agent', catId: requesterCatId } };
}

/** Replays use persisted authorship, even when recovery comes from an ordinary invocation. */
export function approvalCardSocketMessage(stored: StoredMessage, requesterCatId: CatId) {
  const anonymous = stored.from?.kind === 'system' && stored.from.service === 'watcher-panel';
  return {
    id: stored.id,
    from: stored.from,
    type: anonymous ? 'connector' : 'cat',
    ...(stored.source ? { source: stored.source } : {}),
    ...(!anonymous ? { catId: requesterCatId } : {}),
    content: stored.content,
    timestamp: stored.timestamp,
    extra: stored.extra,
  };
}
