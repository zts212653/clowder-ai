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

export type WorkTopicWorksPhase = 'deliveries' | 'works';

/** Ledger order: createdAt desc, then deliveryId desc (matching store.listDeliveries). */
export interface WorkTopicDeliveryPosition {
  readonly at: number;
  readonly id: string;
}

export function isAfterDeliveryPosition(
  position: WorkTopicDeliveryPosition,
  delivery: { readonly createdAt: number; readonly deliveryId: string },
): boolean {
  if (delivery.createdAt !== position.at) return delivery.createdAt < position.at;
  return delivery.deliveryId < position.id;
}

export interface WorkTopicWorksCursor {
  readonly v: 9;
  readonly kind: 'merged';
  /** Membership scope the page was rendered under. */
  readonly scope: string;
  /**
   * Paging lane: the delivery ledger is paged first (keyset on the last delivered
   * entry, so entries added between pages can never re-emit an old card), then the
   * artifact stream with every delivered work suppressed.
   */
  readonly phase: WorkTopicWorksPhase;
  /** Last delivered ledger entry (deliveries lane). */
  readonly deliveryAfter?: WorkTopicDeliveryPosition;
  /** Artifact-page cursor the current window started from (works lane). */
  readonly artifact?: string;
  /** Position inside the current merged window (works lane). */
  readonly offset?: number;
  /**
   * Ledger snapshot the works lane suppresses against. A ledger change invalidates
   * the cursor (the caller must reload the first page), so a work saved to the
   * ledger mid-pagination can never silently disappear.
   */
  readonly ledger?: string;
}

/** Encode the topic page cursor so a membership change invalidates it. */
export function encodeWorkTopicWorksCursor(input: {
  scope: string;
  phase: WorkTopicWorksPhase;
  deliveryAfter?: WorkTopicDeliveryPosition;
  artifactCursor?: string;
  offset?: number;
  ledgerToken?: string;
}): string {
  const payload: WorkTopicWorksCursor = {
    v: 9,
    kind: 'merged',
    scope: input.scope,
    phase: input.phase,
    ...(input.phase === 'deliveries' && input.deliveryAfter ? { deliveryAfter: input.deliveryAfter } : {}),
    ...(input.ledgerToken ? { ledger: input.ledgerToken } : {}),
    ...(input.phase === 'works' && input.artifactCursor ? { artifact: input.artifactCursor } : {}),
    ...(input.phase === 'works' && input.offset ? { offset: input.offset } : {}),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

interface CursorBase {
  readonly v: 9;
  readonly kind: 'merged';
  readonly scope: string;
}

type RawCursor = {
  v?: unknown;
  kind?: unknown;
  scope?: unknown;
  phase?: unknown;
  deliveryAfter?: unknown;
  artifact?: unknown;
  offset?: unknown;
  ledger?: unknown;
};

function decodeDeliveryAfter(raw: unknown): WorkTopicDeliveryPosition | null {
  if (!raw || typeof raw !== 'object') return null;
  const position = raw as { at?: unknown; id?: unknown };
  if (typeof position.at !== 'number' || !Number.isFinite(position.at)) return null;
  if (typeof position.id !== 'string' || position.id.length === 0) return null;
  return { at: position.at, id: position.id };
}

function ledgerOf(candidate: RawCursor): string | undefined | null {
  if (candidate.ledger === undefined) return undefined;
  if (typeof candidate.ledger !== 'string' || candidate.ledger.length === 0) return null;
  return candidate.ledger;
}

function deliveriesCursor(base: CursorBase, candidate: RawCursor): WorkTopicWorksCursor | null {
  const ledger = ledgerOf(candidate);
  if (ledger === null) return null;
  const deliveryAfter =
    candidate.deliveryAfter === undefined ? undefined : decodeDeliveryAfter(candidate.deliveryAfter);
  if (candidate.deliveryAfter !== undefined && !deliveryAfter) return null;
  return {
    ...base,
    phase: 'deliveries',
    ...(deliveryAfter ? { deliveryAfter } : {}),
    ...(ledger ? { ledger } : {}),
  };
}

function worksCursor(base: CursorBase, candidate: RawCursor): WorkTopicWorksCursor | null {
  const ledger = ledgerOf(candidate);
  if (ledger === null) return null;
  const offset = candidate.offset ?? 0;
  if (!isOffset(offset)) return null;
  if (candidate.artifact !== undefined && typeof candidate.artifact !== 'string') return null;
  const artifact = typeof candidate.artifact === 'string' && candidate.artifact ? candidate.artifact : undefined;
  return {
    ...base,
    phase: 'works',
    ...(artifact ? { artifact } : {}),
    ...(offset ? { offset } : {}),
    ...(ledger ? { ledger } : {}),
  };
}

function parseCursorV9(candidate: RawCursor): WorkTopicWorksCursor | null {
  if (candidate.v !== 9 || candidate.kind !== 'merged' || typeof candidate.scope !== 'string') return null;
  const base: CursorBase = { v: 9, kind: 'merged', scope: candidate.scope };
  if (candidate.phase === 'deliveries') return deliveriesCursor(base, candidate);
  if (candidate.phase === 'works') return worksCursor(base, candidate);
  return null;
}

export function decodeWorkTopicWorksCursor(raw: string): WorkTopicWorksCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parseCursorV9(parsed as RawCursor);
  } catch {
    return null;
  }
}
