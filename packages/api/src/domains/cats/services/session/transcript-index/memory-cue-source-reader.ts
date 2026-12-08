import type {
  CueEnvelopeV1,
  MemoryCueDocumentWindowRequest,
  MemoryCueInvalidator,
  RecallScopeV1,
} from '@cat-cafe/shared';

export interface MemoryCueSourceReader {
  read(input: {
    opportunityId?: string;
    family: CueEnvelopeV1['drill']['family'];
    anchor: string;
    expectedRevision: string;
    scope: RecallScopeV1;
    consumerCatId?: string;
    window?: MemoryCueDocumentWindowRequest;
  }): Promise<
    { status: 'ok'; payload: unknown } | { status: 'not_available'; invalidationReason?: MemoryCueInvalidator }
  >;
}
