import * as contract from '@clowder-ai/plugin-contract';
import type { ContextPresentationEnvelope } from '../../../cats/services/session/context/context-presentation.js';

export type ProviderPresentationScope = Pick<
  contract.TurnInitPayload,
  'ownerUserId' | 'threadId' | 'catId' | 'invocationId' | 'sessionEpoch'
>;

export type ProviderPresentationPreparation = { readonly phase: 'prepare_presentation'; readonly attemptRef: string };

export type ProviderPresentationPreparePayload = ProviderPresentationScope &
  ProviderPresentationPreparation & { readonly presentationBudget: contract.TurnInitPayload['presentationBudget'] };

export type ProviderPresentationSettlePayload = ProviderPresentationScope & {
  readonly phase: 'settle_presentation';
  readonly attemptRef: string;
  readonly deliveredRefs: readonly string[];
};

export type ProviderPresentationOmission = {
  readonly opaqueRef: string;
  readonly validFrom: number;
  readonly expiresAt: number;
};

export type ProviderPresentationOffer = ProviderPresentationOmission & {
  readonly envelope: Pick<ContextPresentationEnvelope<never>, 'candidate' | 'admission' | 'segments'>;
};

export type ProviderPresentationPlan = {
  readonly attemptRef: string;
  readonly offers: readonly ProviderPresentationOffer[];
  readonly omitted: readonly ProviderPresentationOmission[];
};

export type ProviderPresentationObservation = {
  readonly generationId: string;
  readonly evidenceRef: string;
  readonly continuityDispositionRef: string;
  readonly occurredAt: number;
};

/** Native facts travel out of band and are never reconstructed from the serialized hook payload. */
export type LifecyclePresentationPermit = { readonly contributionId?: string; readonly sourceFacts: unknown } & (
  | ProviderPresentationPreparation
  | {
      readonly phase: 'settle_presentation';
      readonly attemptRef: string;
      readonly deliveredRefs: readonly string[];
      readonly observation: ProviderPresentationObservation;
    }
);

export type TurnInitWithPresentation = contract.TurnInitPayload & {
  readonly presentation?: ProviderPresentationPreparation;
};
export type TurnInitResultWithPresentation = contract.TurnInitResult & {
  readonly presentationPlan?: ProviderPresentationPlan;
};
type ProviderPresentationSettleResult = { readonly settledRefs: readonly string[] };

// The optional public guard is absent in the preceding contract build. Only an upgraded declaration can opt in.
const lifecycleContract = contract as typeof contract & {
  isTurnProviderSettleResult?: (value: unknown) => value is ProviderPresentationSettleResult;
};

export function isProviderPresentationSettleResult(value: unknown): value is ProviderPresentationSettleResult {
  return lifecycleContract.isTurnProviderSettleResult?.(value) === true;
}
