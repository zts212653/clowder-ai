import {
  APPROVAL_PRODUCER_CATALOG,
  APPROVAL_PRODUCER_IDS,
  type ApprovalHubItem,
  type ApprovalProducerCatalogEntry,
  type ApprovalProducerId,
} from '@cat-cafe/shared';

/** Web compatibility projection derived from the shared producer catalog. */
export type ApprovalFeatureMeta = ApprovalProducerCatalogEntry & { color: string };

export const APPROVAL_FEATURE_IDS = APPROVAL_PRODUCER_IDS;

export const APPROVAL_FEATURES = Object.fromEntries(
  APPROVAL_FEATURE_IDS.map((featureId) => {
    const entry = APPROVAL_PRODUCER_CATALOG[featureId];
    return [featureId, { ...entry, color: entry.colorToken }];
  }),
) as Record<ApprovalProducerId, ApprovalFeatureMeta>;

export function approvalFeatureMeta(featureId: ApprovalProducerId): ApprovalFeatureMeta {
  return APPROVAL_FEATURES[featureId];
}

export function isApprovalItemBatchDecidable(item: ApprovalHubItem): boolean {
  const hasEntityConflict = item.sourceFeatureId === 'F260' && Boolean(item.detail.conflict);
  const digest = item.detail?.decisionDigest;
  return (
    isApprovalItemBatchRejectable(item) &&
    item.sourceFeatureId !== 'F231' &&
    (item.sourceFeatureId !== 'F221' || (typeof digest === 'string' && digest.trim().length > 0)) &&
    item.inlineApprovable &&
    item.decisionMode !== 'claim-select' &&
    !hasEntityConflict
  );
}

/** Compare the JSON-visible frozen card with a fresh Hub read, independent of object key order. */
export function matchesApprovalSnapshot(item: ApprovalHubItem, serialized: string): boolean {
  const visible: Partial<ApprovalHubItem> = { ...item };
  delete visible.ownerUserId;
  function same(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
      return false;
    const left = a as Record<string, unknown>,
      right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]))
    );
  }
  return same(JSON.parse(serialized), JSON.parse(JSON.stringify(visible)));
}

/** Rejecting a whole pending proposal does not approve its unread diff or selected claims. */
export function isApprovalItemBatchRejectable(item: ApprovalHubItem): boolean {
  return item.resolution === 'open' && approvalFeatureMeta(item.sourceFeatureId).decisionSurface === 'approval_hub';
}

export function countApprovalFeatures(
  items?: ReadonlyArray<{ sourceFeatureId: ApprovalProducerId }>,
): Partial<Record<ApprovalProducerId, number>> {
  const counts: Partial<Record<ApprovalProducerId, number>> = {};
  for (const featureId of APPROVAL_FEATURE_IDS) counts[featureId] = 0;
  for (const item of items ?? []) counts[item.sourceFeatureId] = (counts[item.sourceFeatureId] ?? 0) + 1;
  return counts;
}
