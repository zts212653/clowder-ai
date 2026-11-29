import { isWithdrawnMessageSource } from '../../stores/admitted-system-source.js';
import type { IMessageStore } from '../../stores/ports/MessageStore.js';
import type { PersistentSourceCoords, PrivateControlSource } from './invocation-trigger-source.js';
import { QueueLedgerKeys } from './queue-ledger/queue-ledger-keys.js';

export interface PrivateAdmissionReader {
  readPrivateAdmissionFingerprint(threadId: string, entryId: string): Promise<string | null>;
}

export class InvocationSourceError extends Error {
  constructor(
    readonly code: 'task_source_withdrawn' | 'task_control_source_invalid' | 'task_assignment_source_changed',
  ) {
    super(code);
  }
}

export function privateControlSourceWatchKeys(source: PrivateControlSource): string[] {
  const coords = source.persistentSourceCoords;
  return [
    QueueLedgerKeys.privateAdmissions(source.threadId),
    ...(coords ? [`msg:${coords.sourceMessageId}`, `msg:${coords.failureMessageId}`] : []),
  ];
}

/** The Queue row has retired. Its immutable receipt and the original persisted messages remain authoritative. */
export async function requirePrivateControlSource(
  source: PrivateControlSource,
  actor: { userId: string; catId: string; threadId: string },
  messages: Pick<IMessageStore, 'getById'>,
  admissions?: PrivateAdmissionReader,
): Promise<void> {
  if (
    source.userId !== actor.userId ||
    source.threadId !== actor.threadId ||
    !source.targetCatIds.includes(actor.catId) ||
    (await admissions?.readPrivateAdmissionFingerprint(source.threadId, source.queueEntryId)) !==
      source.admissionFingerprint
  )
    throw new InvocationSourceError('task_control_source_invalid');
  const coords = source.persistentSourceCoords;
  if (!coords) {
    if (source.sourceCategory === 'a2a_failure') throw new InvocationSourceError('task_control_source_invalid');
    return;
  }
  await requireFailureSourceCoords(coords, actor, messages);
}

export async function requireFailureSourceCoords(
  coords: PersistentSourceCoords,
  actor: { userId: string; catId: string; threadId: string },
  messages: Pick<IMessageStore, 'getById'>,
): Promise<void> {
  const original = await messages.getById(coords.sourceMessageId);
  const failure = await messages.getById(coords.failureMessageId);
  if (!original || !failure || isWithdrawnMessageSource(original) || isWithdrawnMessageSource(failure))
    throw new InvocationSourceError('task_source_withdrawn');
  if (
    original.id !== coords.sourceMessageId ||
    original.threadId !== coords.sourceThreadId ||
    original.userId !== actor.userId ||
    original.from?.kind !== 'agent' ||
    original.from.catId !== actor.catId ||
    (original.visibility === 'whisper' && !original.revealedAt) ||
    failure.id !== coords.failureMessageId ||
    failure.threadId !== original.threadId ||
    (original.threadId !== actor.threadId && original.extra?.crossPost?.sourceThreadId !== actor.threadId)
  )
    throw new InvocationSourceError('task_control_source_invalid');
  const lifecycle = failure.lifecycle;
  const prestart =
    lifecycle?.kind === 'delivery_failure' &&
    lifecycle.inputMessageId === original.id &&
    failure.from?.kind === 'system' &&
    failure.from.service === 'message_delivery';
  const response =
    lifecycle?.kind === 'response' &&
    lifecycle.inputMessageIds.includes(original.id) &&
    lifecycle.status === 'failed' &&
    failure.userId === actor.userId;
  if (!prestart && !response) throw new InvocationSourceError('task_control_source_invalid');
}
