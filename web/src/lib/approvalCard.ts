import { useCallback, useState, useSyncExternalStore } from "react";
import type { Approval, ApprovalOption, EvolutionExecResult, WorkCardRef } from "./api";
import { createPersistedDraftBucket } from "./draftStore.ts";
import { relayClient } from "./relayClient.ts";

export const EVOLUTION_APPLY_ACTION = "evolution.apply";
export const EVOLUTION_AUTO_DECIDER = "system:evolution-auto";

export type ApprovalSettledState =
  | "pending"
  | "approved"
  | "auto_updated"
  | "undone"
  | "custom_reply"
  | "skipped"
  | "rejected"
  | "canceled";

export function parseEvolutionExecResult(raw?: string): EvolutionExecResult | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as EvolutionExecResult;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function isAutoEvolutionApproval(
  approval: Pick<Approval, "actionType" | "decidedBy">,
): boolean {
  return (
    approval.actionType === EVOLUTION_APPLY_ACTION &&
    approval.decidedBy === EVOLUTION_AUTO_DECIDER
  );
}

export function isEvolutionUndone(
  approval: Pick<Approval, "actionType" | "execResultJson">,
): boolean {
  if (approval.actionType !== EVOLUTION_APPLY_ACTION) return false;
  return Boolean(parseEvolutionExecResult(approval.execResultJson)?.undone);
}

/**
 * Classifies an approval/decision into its canonical display state so inline
 * cards, desktop inbox history, and mobile inbox history stay strictly aligned.
 *
 * For `kind === "decision"`, `status === "rejected"` encodes two outcomes:
 * - non-empty `decisionReason` -> user submitted a custom response (`custom_reply`)
 * - empty `decisionReason` -> user skipped the decision card (`skipped`)
 *
 * For `actionType === "evolution.apply"`:
 * - succeeded & `execResultJson.undone` -> `undone`
 * - succeeded & `decidedBy === "system:evolution-auto"` -> `auto_updated`
 */
export function classifyApprovalState(
  approval: Pick<Approval, "kind" | "status" | "decisionReason"> &
    Partial<Pick<Approval, "actionType" | "decidedBy" | "execStatus" | "execResultJson">>,
): ApprovalSettledState {
  if (approval.status === "pending") return "pending";
  if (approval.status === "approved") {
    if (approval.actionType === EVOLUTION_APPLY_ACTION && approval.execStatus === "succeeded") {
      if (isEvolutionUndone(approval as Pick<Approval, "actionType" | "execResultJson">)) {
        return "undone";
      }
      if (approval.decidedBy === EVOLUTION_AUTO_DECIDER) {
        return "auto_updated";
      }
    }
    return "approved";
  }
  if (approval.status === "canceled") return "canceled";
  if (approval.kind === "decision") {
    return approval.decisionReason?.trim() ? "custom_reply" : "skipped";
  }
  return "rejected";
}

export interface DecisionFormState {
  options: ApprovalOption[];
  allowNote: boolean;
  pickedOptId: string;
  customNote: string;
}

export type DecisionSubmission =
  | { decision: "choose"; option: string; reason?: string }
  | { decision: "reject"; reason: string };

export const DECISION_NOTE_MAX_RUNES = 500;

export function countNoteRunes(text: string) {
  return Array.from(text).length;
}

export function resolvePickedOptionId(
  approval: Pick<Approval, "allowNote" | "options">,
  storedPickedOptId?: string,
): string {
  const options = approval.options ?? [];
  if (storedPickedOptId === "" && approval.allowNote) return "";
  if (storedPickedOptId && options.some((o) => o.id === storedPickedOptId)) {
    return storedPickedOptId;
  }
  if (approval.allowNote) return "";
  return (options.find((o) => o.recommended) ?? options[0])?.id ?? "";
}

export function resolveDecisionForm(state: DecisionFormState) {
  const reason = state.allowNote ? state.customNote.trim() : "";
  const count = countNoteRunes(reason);
  const picked = state.options.find((o) => o.id === state.pickedOptId);
  let submission: DecisionSubmission | null = null;
  if (count <= DECISION_NOTE_MAX_RUNES) {
    if (picked) {
      submission = { decision: "choose", option: picked.id, ...(reason && { reason }) };
    } else if (reason) {
      submission = { decision: "reject", reason };
    }
  }
  return { picked, count, canSubmit: !!submission, submission };
}

export function buildDecisionSkipSubmission(): DecisionSubmission {
  return {
    decision: "reject",
    reason: "",
  };
}

export function approvalWorks(approval: Approval): WorkCardRef[] {
  if (approval.kind !== "decision" || !approval.payloadJson) return [];
  try {
    const refs = JSON.parse(approval.payloadJson)?.workRefs;
    return Array.isArray(refs) ? refs.filter(r =>
      typeof r?.workId === "string" && r.workId && typeof r.title === "string" &&
      typeof r.kind === "string" && (r.agentName == null || typeof r.agentName === "string") && Number.isSafeInteger(r.version) && r.version > 0
    ) : [];
  } catch {
    return [];
  }
}

export function hasPinnedWork(work: { id: string; versions?: { version: number }[] }, ref: Pick<WorkCardRef, "workId" | "version">) {
  return work.id === ref.workId && !!work.versions?.some(v => v.version === ref.version);
}

export function appendReplacementRequest(draft: string, line: string) {
  return draft.endsWith(line) ? draft : [draft, line].filter(Boolean).join("\n");
}

export const APPROVAL_DRAFT_STORAGE_KEY = "clowder-approval-drafts-v1";
export const MAX_APPROVAL_DRAFTS = 100;

export interface ApprovalDraft {
  pickedOptId?: string;
  customNote?: string;
  rejectReason?: string;
  rejectOpen?: boolean;
  updatedAt: number;
}

type DraftPatch = Partial<Omit<ApprovalDraft, "updatedAt">>;

export function resolveApprovalDraftKey(approvalId: string, hostId?: string): string {
  if (!approvalId) return "";
  let scope = "";
  if (hostId !== undefined && hostId !== "") scope = hostId;
  else if (relayClient.isRemoteMode()) {
    const active = relayClient.getActiveHostId();
    if (!active) return "";
    scope = active;
  }
  return JSON.stringify([scope, approvalId]);
}

export function isDraftEmpty(d: DraftPatch | null | undefined): boolean {
  return !d || (d.pickedOptId === undefined && !d.customNote && !d.rejectReason && !d.rejectOpen);
}

function normalizeApprovalDraft(raw: unknown): ApprovalDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const draft: ApprovalDraft = {
    updatedAt: typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt) ? src.updatedAt : 0,
  };
  if (typeof src.pickedOptId === "string") draft.pickedOptId = src.pickedOptId;
  if (typeof src.customNote === "string" && src.customNote.length > 0) draft.customNote = src.customNote;
  if (typeof src.rejectReason === "string" && src.rejectReason.length > 0) draft.rejectReason = src.rejectReason;
  if (src.rejectOpen === true) draft.rejectOpen = true;
  return isDraftEmpty(draft) ? null : draft;
}

export function applyDraftUpdate(
  prev: ApprovalDraft | undefined,
  updater: (prev: ApprovalDraft | undefined) => DraftPatch,
): ApprovalDraft | undefined {
  return normalizeApprovalDraft({ ...updater(prev), updatedAt: Date.now() }) ?? undefined;
}

function sameApprovalDraft(a: ApprovalDraft | undefined, b: ApprovalDraft | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pickedOptId === b.pickedOptId &&
    a.customNote === b.customNote &&
    a.rejectReason === b.rejectReason &&
    a.rejectOpen === b.rejectOpen
  );
}

const approvalDraftBucket = createPersistedDraftBucket<ApprovalDraft>({
  storageKey: APPROVAL_DRAFT_STORAGE_KEY,
  maxEntries: MAX_APPROVAL_DRAFTS,
  pruneMemoryOnSet: true,
  parseEntry: normalizeApprovalDraft,
  serializeEntry: (val, updatedAt) => ({ ...val, updatedAt }),
  equal: sameApprovalDraft,
});

export const flushApprovalDrafts = (): void => approvalDraftBucket.flush();
export const getApprovalDraftSnapshot = (key: string): ApprovalDraft | undefined => approvalDraftBucket.get(key);
export const subscribeApprovalDraft = (key: string, listener: () => void): (() => void) =>
  approvalDraftBucket.subscribe(key, listener);

export function updateApprovalDraft(key: string, updater: (prev: ApprovalDraft | undefined) => DraftPatch): void {
  if (!key) return;
  const next = applyDraftUpdate(approvalDraftBucket.get(key), updater);
  if (next) approvalDraftBucket.set(key, next);
  else approvalDraftBucket.clear(key);
}

export function clearApprovalDraft(key: string): void {
  approvalDraftBucket.clear(key, { flushIfMissing: true });
}

export function useApprovalDraft(key: string) {
  const [localDraft, setLocalDraft] = useState<ApprovalDraft | undefined>(undefined);
  const subscribe = useCallback((cb: () => void) => subscribeApprovalDraft(key, cb), [key]);
  const getSnapshot = useCallback(() => getApprovalDraftSnapshot(key), [key]);
  const storeDraft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const update = useCallback(
    (updater: (prev: ApprovalDraft | undefined) => DraftPatch) => {
      if (key) updateApprovalDraft(key, updater);
      else setLocalDraft((prev) => applyDraftUpdate(prev, updater));
    },
    [key],
  );
  const clear = useCallback(() => {
    if (key) clearApprovalDraft(key);
    else setLocalDraft(undefined);
  }, [key]);
  return { draft: key ? storeDraft : localDraft, update, clear };
}

export const resetApprovalDraftStoreForTest = (): void => approvalDraftBucket.resetForTest();
