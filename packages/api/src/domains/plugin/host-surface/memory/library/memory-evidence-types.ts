import type { EntityProvenance, SharedEntityType } from '@cat-cafe/shared';

export type EvidenceStatus =
  | 'active'
  | 'done'
  | 'archived'
  | 'review'
  | 'invalidated'
  | 'superseded'
  | 'drifted'
  | 'stale'
  | 'historical'
  | 'retired';

export interface EvidenceDrillDown {
  tool: string;
  params: Record<string, string>;
  hint: string;
}

export interface EntityMatch {
  entityId: string;
  type: SharedEntityType;
  canonicalName: string;
  matchedAlias: string;
  surface: string;
  source: 'doc' | 'passage';
  docAnchor: string;
  passageId?: string;
  provenance: EntityProvenance[];
  why: string;
}

/** Observed textual support, not calibrated confidence or source authority. */
export interface RelevanceEvidence {
  state: 'exact_anchor' | 'exact_title' | 'phrase' | 'unknown';
}
