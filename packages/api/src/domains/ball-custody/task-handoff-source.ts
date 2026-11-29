import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';

/** Queue classification only. The managed job and the exact durable wake are verified before binding. */
export function isOrdinaryManagedCommandWake(
  source: Pick<StoredMessage, 'source' | 'from'> | null | undefined,
): boolean {
  return (
    source?.from?.kind === 'system' &&
    source.from.service === 'managed-command-wake' &&
    source.source?.connector === 'hold-ball' &&
    source.source.meta?.ordinaryTaskContinuation === true
  );
}

/** A Task request must enter through Task admission, including malformed persisted requests. */
export function isTaskHandoffSource(
  source: Pick<StoredMessage, 'extra' | 'source' | 'from'> | null | undefined,
): boolean {
  return Boolean(
    source?.extra?.taskHandoff ||
      source?.extra?.taskHandoffInvalid ||
      source?.extra?.taskReviewReturn ||
      isOrdinaryManagedCommandWake(source),
  );
}
