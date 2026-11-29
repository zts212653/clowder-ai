import type { CatId } from '@cat-cafe/shared';
import { isCrossThreadSource } from '../domains/cats/services/agents/invocation/cross-thread-failure-return.js';
import {
  normalizeOwnerAuthProvenance,
  type OwnerAuthProvenance,
} from '../domains/cats/services/owner-auth-provenance.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';

function isEligibleFailureCallerSource(
  source: StoredMessage,
  callerCatId: string,
  targetId: string,
  isFailureReport: boolean,
): boolean {
  return !(
    isFailureReport ||
    (!isCrossThreadSource(source) && callerCatId === targetId) ||
    source.visibility === 'whisper' ||
    source.deliveryStatus === 'canceled' ||
    source.recall ||
    source._tombstone ||
    source.deletedAt
  );
}

/** Resolve the recipients and their shared authority from the same exact durable source receipts. */
export async function resolveFailedResponseReturn(
  store: IMessageStore,
  response: StoredMessage,
  legacy?: { callerCatId?: CatId; ownerAuthProvenance: OwnerAuthProvenance },
): Promise<{
  targetCats: CatId[];
  localSourceMessageIdsByCat: Record<string, string[]>;
  crossThreadSources: StoredMessage[];
  ownerAuthProvenance: OwnerAuthProvenance;
}> {
  const lifecycle = response.lifecycle;
  if (lifecycle?.kind !== 'response') throw new Error('failed response lifecycle identity missing');
  const receipts = [
    ...(response.extra?.a2aFailureReturn ? [response.extra.a2aFailureReturn] : []),
    ...(response.extra?.coveredA2AFailureReturns ?? []),
  ];
  if (!receipts.length) {
    if (!legacy) throw new Error('failed response requires durable admission provenance');
    const originals = await Promise.all(lifecycle.inputMessageIds.map((id) => store.getById(id)));
    const ids = originals.flatMap((source) =>
      source?.from?.kind === 'agent' &&
      source.from.catId === legacy.callerCatId &&
      source.userId === response.userId &&
      source.threadId === response.threadId &&
      !isCrossThreadSource(source) &&
      isEligibleFailureCallerSource(source, source.from.catId, lifecycle.targetId, false)
        ? [source.id]
        : [],
    );
    const localSources: [CatId, string[]][] = legacy.callerCatId && ids.length ? [[legacy.callerCatId, ids]] : [];
    return {
      targetCats: localSources.map(([catId]) => catId),
      localSourceMessageIdsByCat: Object.fromEntries(localSources),
      crossThreadSources: [],
      ownerAuthProvenance: normalizeOwnerAuthProvenance(legacy.ownerAuthProvenance),
    };
  }
  const localSources = new Map<CatId, string[]>();
  const crossThreadSources = new Map<string, StoredMessage>();
  for (const receipt of receipts) {
    const source = await store.getById(receipt.triggerMessageId);
    if (
      !source ||
      source.userId !== response.userId ||
      source.threadId !== response.threadId ||
      source.from?.kind !== 'agent' ||
      source.from.catId !== receipt.callerCatId ||
      !lifecycle.inputMessageIds.includes(source.id) ||
      !source.lifecycle?.dispatchRefs?.some(
        (ref) => ref.targetId === lifecycle.targetId && ref.statusMessageId === response.id,
      )
    )
      throw new Error('failed response covered caller identity mismatch');
    if (!isEligibleFailureCallerSource(source, receipt.callerCatId, lifecycle.targetId, receipt.isFailureReport))
      continue;
    if (isCrossThreadSource(source)) crossThreadSources.set(source.id, source);
    else {
      const catId = receipt.callerCatId as CatId;
      const ids = localSources.get(catId) ?? [];
      if (!ids.includes(source.id)) ids.push(source.id);
      localSources.set(catId, ids);
    }
  }
  const provenances = receipts.map((receipt) => normalizeOwnerAuthProvenance(receipt.ownerAuthProvenance));
  const ownerAuthProvenance = provenances.includes('unknown')
    ? 'unknown'
    : provenances.includes('compatibility_fallback')
      ? 'compatibility_fallback'
      : 'strict';
  return {
    targetCats: [...localSources.keys()],
    localSourceMessageIdsByCat: Object.fromEntries(localSources),
    crossThreadSources: [...crossThreadSources.values()],
    ownerAuthProvenance,
  };
}
