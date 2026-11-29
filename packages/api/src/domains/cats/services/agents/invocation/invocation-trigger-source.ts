import { z } from 'zod';
import type { IMessageStore } from '../../stores/ports/MessageStore.js';
import type { InvocationRecord } from './InvocationRegistry.js';
import { type QueueLedgerEntry, queueLedgerAdmissionFingerprint } from './queue-ledger/QueueLedger.js';

export const persistentSourceCoordsSchema = z
  .object({
    sourceThreadId: z.string().min(1),
    sourceMessageId: z.string().min(1),
    failureMessageId: z.string().min(1),
  })
  .strict();
export type PersistentSourceCoords = z.infer<typeof persistentSourceCoordsSchema>;

export const invocationTriggerSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('message'),
      threadId: z.string().min(1),
      messageId: z.string().min(1),
      persistentSourceCoords: z.array(persistentSourceCoordsSchema).min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('private_control'),
      threadId: z.string().min(1),
      userId: z.string().min(1),
      targetCatIds: z.array(z.string().min(1)).min(1),
      queueEntryId: z.string().min(1),
      admissionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      sourceCategory: z.string().min(1).optional(),
      persistentSourceCoords: persistentSourceCoordsSchema.optional(),
    })
    .strict(),
]);
export type InvocationTriggerSource = z.infer<typeof invocationTriggerSourceSchema>;
export type PrivateControlSource = Extract<InvocationTriggerSource, { kind: 'private_control' }>;

/** Capture once while the server still holds the claimed row, before provider admission retires it. */
export function bindQueueInvocationSource(entry: QueueLedgerEntry): InvocationTriggerSource {
  if (entry.kind !== 'private_input') {
    if (!entry.payload.messageId) throw new Error('Invocation source requires a persisted message');
    return { kind: 'message', threadId: entry.threadId, messageId: entry.payload.messageId };
  }
  return invocationTriggerSourceSchema.parse({
    kind: 'private_control',
    threadId: entry.threadId,
    userId: entry.owner.kind === 'user' ? entry.owner.userId : entry.owner.service,
    targetCatIds: entry.claimedTargetIds ?? entry.targets,
    queueEntryId: entry.id,
    admissionFingerprint: queueLedgerAdmissionFingerprint(entry),
    ...(entry.sourceCategory ? { sourceCategory: entry.sourceCategory } : {}),
    ...(entry.execution.persistentSourceCoords
      ? { persistentSourceCoords: entry.execution.persistentSourceCoords }
      : {}),
  });
}

/** Failed public responses can wake several callers; bind each recipient's own persisted inputs. */
export async function bindQueueInvocationSourceForCat(
  entry: QueueLedgerEntry,
  catId: string,
  messages: Pick<IMessageStore, 'getById'>,
): Promise<InvocationTriggerSource> {
  const source = bindQueueInvocationSource(entry);
  if (source.kind !== 'message' || entry.sourceCategory !== 'a2a_failure') return source;
  const failure = await messages.getById(source.messageId);
  if (failure?.lifecycle?.kind !== 'response') throw new Error('Failure wake has no persisted response');
  // Eligibility was decided by the producer in the atomic response+Queue commit.
  // Never reconstruct it here: an excluded input and a later withdrawal have different authority.
  const ids = entry.execution.failureReturnSourceMessageIdsByCat?.[catId] ?? [];
  const coords = ids.map((id) => ({
    sourceThreadId: source.threadId,
    sourceMessageId: id,
    failureMessageId: failure.id,
  }));
  if (!coords.length) throw new Error('Failure wake has no persisted caller input');
  return { ...source, persistentSourceCoords: coords };
}

/** Legacy principals remain Message-bound; a synthetic id never becomes a control grant by parsing it. */
export function readInvocationTriggerSource(
  record: Pick<InvocationRecord, 'triggerSource' | 'threadId' | 'originTriggerMessageId' | 'a2aTriggerMessageId'>,
): InvocationTriggerSource | undefined {
  if (record.triggerSource) return record.triggerSource;
  const messageId = record.originTriggerMessageId ?? record.a2aTriggerMessageId;
  return messageId ? { kind: 'message', threadId: record.threadId, messageId } : undefined;
}

export type InvocationSourceReference =
  | InvocationTriggerSource
  | { kind?: undefined; threadId: string; messageId: string };

export function invocationSourceMessageCoordinate(source: InvocationSourceReference | undefined) {
  return source && source.kind !== 'private_control'
    ? { threadId: source.threadId, messageId: source.messageId }
    : undefined;
}
