import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Approval,
  ApprovalOption,
  EvolutionExecResult,
  WindowsElevateExecResult,
  WorkCardRef,
} from "./api";
import { relayClient } from "./relayClient.ts";

export const EVOLUTION_APPLY_ACTION = "evolution.apply";
export const EVOLUTION_AUTO_DECIDER = "system:evolution-auto";
export const WINDOWS_ELEVATE_ACTION = "windows.elevate";
export const ELEVATE_SESSION_AUTO_DECIDER = "system:elevate-session";

export type ProfileRow = { approval: Approval; target: string; fields: string[]; version: number };

// Work backwards so earlier receipts for the same member never split a new round.
export function profileRounds(items: readonly import("./messagePresentation").TimelineItem[], lookup: (id: string) => Approval | undefined) {
  const rounds = new Map<string, ProfileRow[]>();
  let source = "";
  let rows: ProfileRow[] = [];
  const seen = new Set<string>();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const msg = item.kind === "message" ? item.message : undefined;
    const a = msg?.approvalId && lookup(msg.approvalId);
    if (!a || !msg || msg.senderType !== "system" || msg.content || a.actionType !== EVOLUTION_APPLY_ACTION || a.kind !== "action" || a.status === "canceled" ||
        !a.sourceMessageId || !a.agentId || a.cardMessageId !== msg.id || a.topicId !== msg.topicId) continue;
    let p;
    try { p = JSON.parse(a.payloadJson || "{}"); } catch { continue; }
    const fields = p?.field ? [p.field] : p?.fields;
    if (p?.targetType !== "profile" || !p.targetId || !Array.isArray(fields) || !fields.length) continue;
    const key = JSON.stringify([a.topicId, a.sourceMessageId, a.agentId]);
    if (source !== key || seen.has(p.targetId)) {
      seen.clear();
      source = key;
      rows = [];
      rounds.set(msg.id, rows);
    } else rounds.set(msg.id, []);
    seen.add(p.targetId);
    rows.push({ approval: a, target: p.targetId, fields, version: p.baseVersion });
  }
  for (const [id, group] of rounds) {
    if (group.length === 1 && group[0].fields.length === 1) rounds.delete(id);
    else group.reverse();
  }
  return rounds;
}

export function stripLegacyRecSuffix(label: string) {
  return label.replace(/\s*[（(](推荐|recommended)[）)]$/i, "") || label;
}

export function classifyApprovalRisk(a: Pick<Approval, "preview" | "actionType">) {
  return a.preview?.some(row => row.tone === "risk") ||
    ["friend.send", "group.send", "schedule.delete", "agent.delete", WINDOWS_ELEVATE_ACTION].includes(a.actionType);
}

export function partitionApprovalPreview(rows: NonNullable<Approval["preview"]>) {
  return { risks: rows.filter(r => r.tone === "risk"), rest: rows.filter(r => r.tone !== "risk") };
}

export function hasDecisionArchiveDetails(
  approval: Pick<Approval, "summary" | "options" | "preview">,
): boolean {
  return Boolean(
    approval.summary?.trim() ||
      (approval.options && approval.options.length > 0) ||
      (approval.preview && approval.preview.length > 0),
  );
}

// One mounted card only. No observation means unknown, including submissions before the first intersection.
export function useApprovalAttention(pending: boolean) {
  const card = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<string[]>([]);
  const read = useRef<() => number | undefined>(() => undefined);
  useEffect(() => {
    if (!pending || !card.current || typeof IntersectionObserver === "undefined") return;
    let intersecting = false, elapsed = 0;
    let since: number | undefined;
    const sync = () => {
      const now = performance.now();
      if (since !== undefined) elapsed += now - since;
      since = intersecting && !document.hidden ? now : undefined;
    };
    const observer = new IntersectionObserver(entries => {
      intersecting = entries[entries.length - 1].isIntersecting;
      sync();
    });
    observer.observe(card.current);
    document.addEventListener("visibilitychange", sync);
    read.current = () => {
      sync();
      return elapsed || since !== undefined ? Math.round(elapsed) : undefined;
    };
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      read.current = () => undefined;
    };
  }, [pending]);
  return {
    card, opened,
    markOpened: (id: string) => setOpened(prev => prev.includes(id) ? prev : [...prev, id]),
    sample() {
      const visibleMs = read.current();
      return visibleMs === undefined ? undefined : { visibleMs, workOpened: opened.length > 0 };
    },
  };
}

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

export function parseWindowsElevateExecResult(raw?: string): WindowsElevateExecResult | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as WindowsElevateExecResult;
    if (!parsed || typeof parsed !== "object" || typeof parsed.exitCode !== "number") {
      return null;
    }
    return parsed;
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
 * For legacy decision cards, `status === "rejected"` encodes two outcomes:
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
    if (approval.status === "steered") return "custom_reply";
    if (approval.status === "skipped") return "skipped";
    return approval.decisionReason?.trim() ? "custom_reply" : "skipped";
  }
  return "rejected";
}

/**
 * Whether an approved-but-failed card may be reopened for "review latest & re-confirm".
 *
 * The server decides this (only evolution.apply cards that failed on a version conflict) and
 * ships it as `reopenable`; that flag is authoritative whenever present so the client never
 * reclassifies ordinary failures (storage errors, already-applied drafts, missing targets) as
 * actionable. Locally constructed objects without the flag (optimistic updates, tests) fall back
 * to the shape-based heuristic, which mirrors the server's rule for the common case.
 */
export function isReopenableApproval(
  approval: Pick<Approval, "kind" | "status"> & Partial<Pick<Approval, "actionType" | "execStatus" | "reopenable">>,
): boolean {
  if (typeof approval.reopenable === "boolean") return approval.reopenable;
  return approval.kind === "action" && approval.status === "approved" &&
    approval.execStatus === "failed" && approval.actionType === EVOLUTION_APPLY_ACTION;
}

export interface DecisionFormState {
  options: ApprovalOption[];
  allowNote: boolean;
  pickedOptId: string;
  customNote: string;
}

export type DecisionSubmission =
  | { decision: "choose"; option: string; reason?: string }
  | { decision: "steer"; reason: string }
  | { decision: "skip" };

export const DECISION_NOTE_MAX_RUNES = 500;

export function countNoteRunes(text: string) {
  return Array.from(text).length;
}

export function resolvePickedOptionId(
  approval: Pick<Approval, "allowNote" | "options">,
  storedPickedOptId?: string,
): string {
  const options = approval.options ?? [];
  if (storedPickedOptId && options.some((o) => o.id === storedPickedOptId)) {
    return storedPickedOptId;
  }
  return "";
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
      submission = { decision: "steer", reason };
    }
  }
  return { picked, count, canSubmit: !!submission, submission };
}

export function buildDecisionSkipSubmission(): DecisionSubmission {
  return { decision: "skip" };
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
const getDraftStorage = (): Storage | null => { try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; } };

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
  try {
    const raw = getDraftStorage()?.getItem(key);
    return raw ? normalizeDraft(JSON.parse(raw)) : undefined;
  } catch { return undefined; }
}

export function clearApprovalDraft(key: string): void {
  if (!key) return;
  try { getDraftStorage()?.removeItem(key); } catch { /* ignore */ }
}

export function useApprovalDraft(key: string) {
  const [draft, setDraft] = useState<ApprovalDraft | undefined>(() => getApprovalDraft(key));
  const update = useCallback(
    (u: (prev: ApprovalDraft | undefined) => Partial<ApprovalDraft>) => {
      setDraft((prev) => {
        const next = normalizeDraft(u(prev));
        if (key) {
          try {
            if (next) getDraftStorage()?.setItem(key, JSON.stringify(next));
            else getDraftStorage()?.removeItem(key);
          } catch { /* keep memory */ }
        }
        return next;
      });
    },
    [key],
  );
  const clear = useCallback(() => {
    clearApprovalDraft(key);
    setDraft(undefined);
  }, [key]);
  return { draft, update, clear };
}
