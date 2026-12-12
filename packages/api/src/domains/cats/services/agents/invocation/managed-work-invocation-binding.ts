import type { CatId, ManagedWorkBinding } from '@cat-cafe/shared';
import type { IThreadStore } from '../../stores/ports/ThreadStore.js';
import type { OwnerAuthProvenance } from './owner-auth-provenance.js';

/**
 * Legacy workflow-sop managed-work attempt binding was retired with S0-3.
 * Kept as a no-op hook until callers drop optional managed-work attribution.
 */
export async function resolveManagedWorkInvocationBinding(_input: {
  ownerAuthProvenance: OwnerAuthProvenance;
  ownerUserId: string;
  threadId: string;
  executorCatId: CatId;
  threadStore: IThreadStore | null;
}): Promise<ManagedWorkBinding | undefined> {
  return undefined;
}
