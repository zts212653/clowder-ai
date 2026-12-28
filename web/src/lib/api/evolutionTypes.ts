import type { Approval } from "./topicsTypes.ts";

export interface EvolutionPayload {
  fields?: string[];
  changes?: Record<string, string>;
  bases?: Record<string, string>;
  targetType: "memory" | "profile" | string;
  targetId: string;
  field?: string;
  baseVersion: number;
  baseText?: string;
  afterText: string;
  sources?: string[];
  delete?: boolean;
  evidence?: { topicId?: string; messageId?: string }[];
}
export interface EvolutionExecResult {
  targetType: string;
  targetId: string;
  field?: string;
  beforeSnapshotVersion: number;
  afterVersion: number;
  beforeEmpty?: boolean;
  deleted?: boolean;
  undone?: boolean;
  undoVersion?: number;
}
export interface EvolutionEvidenceDetail {
  topicId?: string;
  topicTitle?: string;
  messageId: string;
  senderType?: string;
  senderName?: string;
  agentId?: string;
  createdAt?: string;
  snippet?: string;
  missing?: boolean;
}
export interface EvolutionDetailResponse {
  currentFields?: Record<string, string>;
  profileConflict?: boolean;
  approval: Approval;
  payload: EvolutionPayload;
  targetLabel?: string;
  targetMissing?: boolean;
  currentVersion?: number;
  currentText?: string;
  execResult?: EvolutionExecResult;
  undoable: boolean;
  undoBlockedReason?: string;
  evidenceDetails?: EvolutionEvidenceDetail[];
}
export interface EvolutionUndoResult {
  approval: Approval;
  undoVersion: number;
}
/** Structured conflict returned by 409 responses (resolve/create/reopen) for evolution cards. */
export interface ApprovalPreflightConflict {
  code: string;
  message?: string;
  targetType?: string;
  targetId?: string;
  field?: string;
  expectedVersion?: number;
  currentVersion?: number;
  currentContent?: string;
  /** True when the card is approved+failed and must be reopened before re-confirming. */
  reopenable?: boolean;
}
export interface EvolutionReopenResult {
  approval: Approval;
  conflict: ApprovalPreflightConflict | null;
}
