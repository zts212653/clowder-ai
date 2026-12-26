import { useCallback, useState, useSyncExternalStore } from "react";
import type { Approval, ApprovalOption, EvolutionExecResult, WorkCardRef } from "./api";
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

export interface ApprovalDraft { pickedOptId?: string; customNote?: string; rejectReason?: string; rejectOpen?: boolean; }
const draftCache = new Map<string, ApprovalDraft>();
const draftListeners = new Map<string, Set<() => void>>();
const getDraftStorage = (): Storage | null => { try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; } };
const emitDraftKey = (key: string): void => { draftListeners.get(key)?.forEach((fn) => fn()); };

export function resolveApprovalDraftKey(approvalId: string, hostId?: string): string {
  if (!approvalId) return "";
  const scope = hostId || (relayClient.isRemoteMode() ? relayClient.getActiveHostId() : "");
  if (!scope && relayClient.isRemoteMode()) return "";
  return `clowder-approval-draft:v1:${encodeURIComponent(scope)}:${encodeURIComponent(approvalId)}`;
}

function normalizeDraft(raw: unknown): ApprovalDraft | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>, d: ApprovalDraft = {};
  if (typeof s.pickedOptId === "string") d.pickedOptId = s.pickedOptId;
  if (typeof s.customNote === "string" && s.customNote) d.customNote = s.customNote;
  if (typeof s.rejectReason === "string" && s.rejectReason) d.rejectReason = s.rejectReason;
  if (s.rejectOpen === true) d.rejectOpen = true;
  return d.pickedOptId === undefined && !d.customNote && !d.rejectReason && !d.rejectOpen ? undefined : d;
}

export function getApprovalDraft(key: string): ApprovalDraft | undefined {
  if (!key) return undefined;
  if (draftCache.has(key)) return draftCache.get(key);
  try {
    const raw = getDraftStorage()?.getItem(key);
    const d = raw ? normalizeDraft(JSON.parse(raw)) : undefined;
    if (d) draftCache.set(key, d);
    return d;
  } catch { return undefined; }
}

export function subscribeApprovalDraft(key: string, cb: () => void): () => void {
  if (!key) return () => {};
  const set = draftListeners.get(key) ?? new Set<() => void>();
  draftListeners.set(key, set);
  set.add(cb);
  return () => { set.delete(cb); if (set.size === 0) draftListeners.delete(key); };
}

export function clearApprovalDraft(key: string): void {
  if (!key) return;
  draftCache.delete(key);
  try { getDraftStorage()?.removeItem(key); } catch { /* ignore */ }
  emitDraftKey(key);
}

export function updateApprovalDraft(key: string, updater: (prev: ApprovalDraft | undefined) => Partial<ApprovalDraft>): void {
  if (!key) return;
  const prev = getApprovalDraft(key), next = normalizeDraft(updater(prev));
  if (prev === next || (!!prev && !!next && prev.pickedOptId === next.pickedOptId &&
    prev.customNote === next.customNote && prev.rejectReason === next.rejectReason && prev.rejectOpen === next.rejectOpen)) return;
  if (next) { draftCache.set(key, next); try { getDraftStorage()?.setItem(key, JSON.stringify(next)); } catch { /* keep memory */ } }
  else { draftCache.delete(key); try { getDraftStorage()?.removeItem(key); } catch { /* ignore */ } }
  emitDraftKey(key);
}

export function useApprovalDraft(key: string) {
  const [local, setLocal] = useState<ApprovalDraft | undefined>(undefined);
  const draft = useSyncExternalStore(
    useCallback((cb: () => void) => subscribeApprovalDraft(key, cb), [key]),
    useCallback(() => getApprovalDraft(key), [key]),
    useCallback(() => getApprovalDraft(key), [key]),
  );
  const update = useCallback(
    (u: (prev: ApprovalDraft | undefined) => Partial<ApprovalDraft>) => key ? updateApprovalDraft(key, u) : setLocal((p) => normalizeDraft(u(p))),
    [key],
  );
  const clear = useCallback(() => key ? clearApprovalDraft(key) : setLocal(undefined), [key]);
  return { draft: key ? draft : local, update, clear };
}

export const resetApprovalDraftStoreForTest = (): void => { draftCache.clear(); draftListeners.clear(); };
