import type { MatterReadDetails, MemoryCueDocumentWindowRequest, RecallScopeV1 } from '@cat-cafe/shared';
import type { MemoryCueDrillCoordinate } from './MemoryCueDrillHandleService.js';
import type { MemoryCueInvalidationReason } from './MemoryCueEpisodeStore.js';

export type ReadMatterDrill = (
  scope: RecallScopeV1,
  consumerCatId: string,
  details: MatterReadDetails,
) => ReturnType<MemoryCueSourceReader['read']>;

export interface MemoryCueSourceReader {
  read(input: {
    opportunityId?: string;
    family: MemoryCueDrillCoordinate['family'];
    anchor: string;
    expectedRevision: string;
    scope: RecallScopeV1;
    consumerCatId?: string;
    window?: MemoryCueDocumentWindowRequest;
  }): Promise<
    { status: 'ok'; payload: unknown } | { status: 'not_available'; invalidationReason?: MemoryCueInvalidationReason }
  >;
}
