import { createHash } from 'node:crypto';
import type { GlobalArtifactDTO, WorkTopicDelivery } from '@cat-cafe/shared';

export type WorkTopicWorkCard =
  | { readonly kind: 'thread-work'; readonly artifact: GlobalArtifactDTO; readonly createdAt: number }
  | { readonly kind: 'topic-delivery'; readonly delivery: WorkTopicDelivery; readonly createdAt: number }
  | {
      readonly kind: 'merged';
      readonly artifact: GlobalArtifactDTO;
      readonly delivery: WorkTopicDelivery;
      readonly createdAt: number;
    };

/**
 * Cursor scope: membership changes must invalidate an old works cursor so paging
 * can neither skip nor duplicate entries after a conversation joins/leaves.
 */
export function computeWorkTopicWorksScope(input: {
  userId: string;
  workTopicId: string;
  membershipVersion: number;
  projectId?: string | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([input.userId, input.workTopicId, input.membershipVersion, input.projectId ?? null]))
    .digest('hex')
    .slice(0, 32);
}

function latestWorkByContentRef(artifacts: readonly GlobalArtifactDTO[]): Map<string, GlobalArtifactDTO> {
  const byContentRef = new Map<string, GlobalArtifactDTO>();
  for (const artifact of artifacts) {
    const contentRef = artifact.work?.contentRef;
    if (!contentRef) continue;
    const current = byContentRef.get(contentRef);
    if (!current || (artifact.work?.ownerRevision ?? 0) > (current.work?.ownerRevision ?? 0)) {
      byContentRef.set(contentRef, artifact);
    }
  }
  return byContentRef;
}

/**
 * Merge track A (conversation works) with track B (explicit delivery ledger).
 *
 * A delivery that names the same F309 `contentRef` as a collected work becomes a
 * single card, while same-named files from different repositories/conversations
 * stay distinct because identity is the contentRef / delivery id, never the name.
 */
export function mergeWorkTopicWorks(
  artifacts: readonly GlobalArtifactDTO[],
  deliveries: readonly WorkTopicDelivery[],
): WorkTopicWorkCard[] {
  const byContentRef = latestWorkByContentRef(artifacts);
  const cards: WorkTopicWorkCard[] = [];
  const mergedContentRefs = new Set<string>();
  for (const delivery of deliveries) {
    const contentRef = delivery.sourceWorkContentRef;
    const artifact = contentRef ? byContentRef.get(contentRef) : undefined;
    if (!artifact || !contentRef) {
      cards.push({ kind: 'topic-delivery', delivery, createdAt: delivery.createdAt });
      continue;
    }
    mergedContentRefs.add(contentRef);
    cards.push({ kind: 'merged', artifact, delivery, createdAt: Math.max(artifact.createdAt, delivery.createdAt) });
  }
  for (const artifact of artifacts) {
    const contentRef = artifact.work?.contentRef;
    if (contentRef && mergedContentRefs.has(contentRef)) continue;
    cards.push({ kind: 'thread-work', artifact, createdAt: artifact.createdAt });
  }
  return cards.sort((left, right) => right.createdAt - left.createdAt || cardKey(left).localeCompare(cardKey(right)));
}

function cardKey(card: WorkTopicWorkCard): string {
  if (card.kind === 'thread-work') return `a:${card.artifact.threadId}`;
  if (card.kind === 'topic-delivery') return `d:${card.delivery.deliveryId}`;
  return `m:${card.delivery.deliveryId}`;
}

export interface WorkTopicWorksCursor {
  readonly v: 1;
  /** Membership scope the page was rendered under. */
  readonly scope: string;
  /** Wrapped artifact-page cursor; absent when the artifact page is exhausted. */
  readonly cursor?: string;
}

/** Encode the topic page cursor so a membership change invalidates it. */
export function encodeWorkTopicWorksCursor(input: { scope: string; cursor?: string }): string {
  const payload: WorkTopicWorksCursor = {
    v: 1,
    scope: input.scope,
    ...(input.cursor ? { cursor: input.cursor } : {}),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeWorkTopicWorksCursor(raw: string): WorkTopicWorksCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = parsed as { v?: unknown; scope?: unknown; cursor?: unknown };
    if (candidate.v !== 1 || typeof candidate.scope !== 'string') return null;
    if (candidate.cursor !== undefined && typeof candidate.cursor !== 'string') return null;
    return {
      v: 1,
      scope: candidate.scope,
      ...(typeof candidate.cursor === 'string' && candidate.cursor ? { cursor: candidate.cursor } : {}),
    };
  } catch {
    return null;
  }
}
