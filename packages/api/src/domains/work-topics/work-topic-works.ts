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
 * Identity is the F309 `contentRef`, never the name or the source: a delivery that
 * names a collected work becomes ONE card, and two deliveries naming the same work
 * (different idempotency keys) also collapse to that single card. Same-named files
 * from different repositories/conversations stay distinct because they have
 * different contentRefs.
 */
export function mergeWorkTopicWorks(
  artifacts: readonly GlobalArtifactDTO[],
  deliveries: readonly WorkTopicDelivery[],
): WorkTopicWorkCard[] {
  const byContentRef = latestWorkByContentRef(artifacts);
  const deliveryByContentRef = new Map<string, WorkTopicDelivery>();
  const standalone: WorkTopicDelivery[] = [];
  for (const delivery of deliveries) {
    const contentRef = delivery.sourceWorkContentRef;
    if (!contentRef) {
      standalone.push(delivery);
      continue;
    }
    const current = deliveryByContentRef.get(contentRef);
    if (!current || delivery.createdAt > current.createdAt) deliveryByContentRef.set(contentRef, delivery);
  }

  const cards: WorkTopicWorkCard[] = [];
  for (const [contentRef, delivery] of deliveryByContentRef) {
    const artifact = byContentRef.get(contentRef);
    if (!artifact) {
      cards.push({ kind: 'topic-delivery', delivery, createdAt: delivery.createdAt });
      continue;
    }
    cards.push({ kind: 'merged', artifact, delivery, createdAt: Math.max(artifact.createdAt, delivery.createdAt) });
  }
  for (const delivery of standalone) {
    cards.push({ kind: 'topic-delivery', delivery, createdAt: delivery.createdAt });
  }
  const claimedContentRefs = new Set([...deliveryByContentRef.keys()]);
  for (const artifact of artifacts) {
    const contentRef = artifact.work?.contentRef;
    if (contentRef && claimedContentRefs.has(contentRef)) continue;
    cards.push({ kind: 'thread-work', artifact, createdAt: artifact.createdAt });
  }
  return cards.sort((left, right) => compareWorkTopicPositions(positionOf(left), positionOf(right)));
}

/** Stable identity of one card; the same work always yields the same key. */
export function workTopicCardKey(card: WorkTopicWorkCard): string {
  if (card.kind === 'topic-delivery') return `d:${card.delivery.deliveryId}`;
  const contentRef = card.artifact.work?.contentRef;
  if (contentRef) return `c:${contentRef}`;
  // Works without a contentRef fall back to their own coordinates (a thread can
  // hold several such works, so the thread id alone is not an identity).
  return `a:${card.artifact.threadId}:${card.artifact.createdAt}:${card.artifact.name ?? ''}`;
}

export interface WorkTopicWorksPosition {
  readonly createdAt: number;
  readonly key: string;
}

export function positionOf(card: WorkTopicWorkCard): WorkTopicWorksPosition {
  return { createdAt: card.createdAt, key: workTopicCardKey(card) };
}

/**
 * THE ordering rule for topic cards: newest first, then stable card key ascending.
 * Sorting, pagination and the cursor comparison all use this one comparator, so a
 * tie (same timestamp, e.g. `a.pdf` vs `Z.pdf`) can never be dropped by a second,
 * subtly different rule.
 */
export function compareWorkTopicPositions(left: WorkTopicWorksPosition, right: WorkTopicWorksPosition): number {
  if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt;
  if (left.key === right.key) return 0;
  return left.key < right.key ? -1 : 1;
}

export interface WorkTopicWorksPage {
  readonly cards: WorkTopicWorkCard[];
  readonly artifacts: GlobalArtifactDTO[];
  readonly deliveries: WorkTopicDelivery[];
  /** Page-local card count; the same unit the artifact page reports as `pageTotal`. */
  readonly pageTotal: number;
  readonly next?: WorkTopicWorksPosition;
}

/** Sort position of the last card already delivered, for keyset paging. */
export function worksPositionOf(card: WorkTopicWorkCard): WorkTopicWorksPosition {
  return positionOf(card);
}

/**
 * One page of the merged stream. Cards are ordered by (createdAt desc, key asc);
 * the cursor is the last delivered position, so a page never repeats a card even
 * when a delivery and its source work would otherwise land on different pages.
 */
export function paginateWorkTopicCards(
  cards: readonly WorkTopicWorkCard[],
  after: WorkTopicWorksPosition | undefined,
  pageSize: number,
): WorkTopicWorksPage {
  const remaining = after ? cards.filter((card) => compareWorkTopicPositions(positionOf(card), after) > 0) : [...cards];
  const page = remaining.slice(0, pageSize);
  const artifacts: GlobalArtifactDTO[] = [];
  const deliveries: WorkTopicDelivery[] = [];
  for (const card of page) {
    if (card.kind === 'thread-work') artifacts.push(card.artifact);
    else if (card.kind === 'topic-delivery') deliveries.push(card.delivery);
    else {
      artifacts.push(card.artifact);
      deliveries.push(card.delivery);
    }
  }
  const last = page.at(-1);
  return {
    cards: page,
    artifacts,
    deliveries,
    pageTotal: page.length,
    ...(last && remaining.length > page.length ? { next: worksPositionOf(last) } : {}),
  };
}

export interface WorkTopicWorksCursor {
  readonly v: 5;
  readonly kind: 'merged';
  /** Membership scope the page was rendered under. */
  readonly scope: string;
  /**
   * Underlying artifact-page cursor this window started from. It advances the
   * bounded history read, so deeper (older) works are reachable page by page.
   */
  readonly artifact?: string;
  /** Position inside the current merged window (survives empty artifact batches). */
  readonly offset: number;
  /** Delivery ids already delivered; a merged card must never resurface standalone. */
  readonly seen?: string[];
}

/** Encode the topic page cursor so a membership change invalidates it. */
export function encodeWorkTopicWorksCursor(input: {
  scope: string;
  artifactCursor?: string;
  offset?: number;
  seen?: readonly string[];
}): string {
  const payload: WorkTopicWorksCursor = {
    v: 5,
    kind: 'merged',
    scope: input.scope,
    ...(input.artifactCursor ? { artifact: input.artifactCursor } : {}),
    offset: input.offset ?? 0,
    ...(input.seen && input.seen.length > 0 ? { seen: [...input.seen] } : {}),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeSeen(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((entry): entry is string => typeof entry === 'string');
  return ids.length === raw.length ? [...new Set(ids)] : null;
}

export function decodeWorkTopicWorksCursor(raw: string): WorkTopicWorksCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = parsed as {
      v?: unknown;
      kind?: unknown;
      scope?: unknown;
      artifact?: unknown;
      offset?: unknown;
      seen?: unknown;
    };
    if (candidate.v !== 5 || candidate.kind !== 'merged' || typeof candidate.scope !== 'string') return null;
    if (candidate.artifact !== undefined && typeof candidate.artifact !== 'string') return null;
    const offset = candidate.offset === undefined ? 0 : candidate.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return null;
    const seen = decodeSeen(candidate.seen);
    if (!seen) return null;
    const artifact = typeof candidate.artifact === 'string' && candidate.artifact ? candidate.artifact : undefined;
    return {
      v: 5,
      kind: 'merged',
      scope: candidate.scope,
      ...(artifact ? { artifact } : {}),
      offset,
      ...(seen.length > 0 ? { seen } : {}),
    };
  } catch {
    return null;
  }
}
