import type { Message } from "./api/topicsTypes.ts";
import { stripLegacyRecSuffix } from "./approvalCard.ts";

const ZH_DECISION_PREFIX_RE = /^【拍板回执】\s*/;
const ZH_APPROVAL_PREFIX_RE = /^【审批回执】\s*/;
const EN_DECISION_PREFIX_RE = /^\[Decision Receipt\]\s*/;
const EN_APPROVAL_PREFIX_RE = /^\[Approval Receipt\]\s*/;

export type ApprovalReceiptStatus =
  | "decided"
  | "responded"
  | "skipped"
  | "approved"
  | "failed"
  | "rejected"
  | "approval";

export interface ParsedApprovalReceipt {
  kind: "decision" | "approval";
  status: ApprovalReceiptStatus;
  primary: string;
  context?: string;
  detail?: string;
  detailKind?: "note" | "reason";
}

export function isApprovalReceiptContent(content?: string): boolean {
  if (!content) return false;
  const trimmed = content.trimStart();
  return (
    ZH_DECISION_PREFIX_RE.test(trimmed) ||
    ZH_APPROVAL_PREFIX_RE.test(trimmed) ||
    EN_DECISION_PREFIX_RE.test(trimmed) ||
    EN_APPROVAL_PREFIX_RE.test(trimmed)
  );
}

export function isAdjacentApprovalReceipt(
  prevMessage: Pick<Message, "id" | "approvalId"> | undefined,
  message: Pick<
    Message,
    | "channel"
    | "senderType"
    | "content"
    | "triggerMessageId"
    | "approvalId"
    | "workRef"
    | "workRefs"
    | "attachments"
  >,
): boolean {
  if (!prevMessage?.approvalId) return false;
  if (message.senderType !== "system") return false;
  if (message.channel && message.channel !== "public") return false;
  if (
    message.approvalId ||
    message.workRef ||
    message.workRefs?.length ||
    message.attachments?.length
  ) {
    return false;
  }
  const triggerId = message.triggerMessageId?.trim();
  if (!triggerId || triggerId !== prevMessage.id) return false;
  return isApprovalReceiptContent(message.content);
}

function parseZhDecision(rest: string): ParsedApprovalReceipt | null {
  const chosen = /^已选定「([\s\S]+)」（针对「([^」]+)」）(?:\s*·\s*附言：([\s\S]+))?$/.exec(rest);
  if (chosen) {
    const note = chosen[3]?.trim();
    return {
      kind: "decision",
      status: "decided",
      primary: stripLegacyRecSuffix(chosen[1].trim()),
      context: chosen[2].trim() || undefined,
      detail: note || undefined,
      detailKind: note ? "note" : undefined,
    };
  }
  const custom = /^自定义回复（针对「([^」]+)」）：([\s\S]+)$/.exec(rest);
  if (custom) {
    return {
      kind: "decision",
      status: "responded",
      primary: custom[2].trim(),
      context: custom[1].trim() || undefined,
    };
  }
  const skipped = /^已跳过「([\s\S]+)」$/.exec(rest);
  if (skipped) {
    return { kind: "decision", status: "skipped", primary: skipped[1].trim() };
  }
  return null;
}

function parseZhApproval(rest: string): ParsedApprovalReceipt | null {
  const approved = /^已批准「([\s\S]+?)」(?:（[^）]+）)?(?:\s*·\s*([\s\S]+))?$/.exec(rest);
  if (approved) {
    const title = approved[1].trim();
    const tail = approved[2]?.trim() ?? "";
    const failMatch = /^执行失败(?:：([\s\S]*))?$/.exec(tail);
    if (failMatch) {
      return {
        kind: "approval",
        status: "failed",
        primary: title,
        detail: failMatch[1]?.trim() || undefined,
      };
    }
    const resultMatch = /^执行结果：([\s\S]*)$/.exec(tail);
    const detail = resultMatch
      ? resultMatch[1].trim() || undefined
      : tail && !/^服务端已执行完成$/.test(tail)
        ? tail
        : undefined;
    return { kind: "approval", status: "approved", primary: title, detail };
  }
  const rejected = /^已拒绝「([\s\S]+?)」(?:（[^）]+）)?(?:\s*·\s*原因：([\s\S]+))?$/.exec(rest);
  if (rejected) {
    const reason = rejected[2]?.trim();
    return {
      kind: "approval",
      status: "rejected",
      primary: rejected[1].trim(),
      detail: reason || undefined,
      detailKind: reason ? "reason" : undefined,
    };
  }
  return null;
}

function parseEnDecision(rest: string): ParsedApprovalReceipt | null {
  const chosen = /^Selected "([\s\S]+)" \(for "([^"]+)"\)(?:\s*·\s*Note:\s*([\s\S]+))?$/.exec(rest);
  if (chosen) {
    const note = chosen[3]?.trim();
    return {
      kind: "decision",
      status: "decided",
      primary: stripLegacyRecSuffix(chosen[1].trim()),
      context: chosen[2].trim() || undefined,
      detail: note || undefined,
      detailKind: note ? "note" : undefined,
    };
  }
  const custom = /^Custom response \(for "([^"]+)"\):\s*([\s\S]+)$/.exec(rest);
  if (custom) {
    return {
      kind: "decision",
      status: "responded",
      primary: custom[2].trim(),
      context: custom[1].trim() || undefined,
    };
  }
  const skipped = /^Skipped "([\s\S]+)"$/.exec(rest);
  if (skipped) {
    return { kind: "decision", status: "skipped", primary: skipped[1].trim() };
  }
  return null;
}

function parseEnApproval(rest: string): ParsedApprovalReceipt | null {
  const approved = /^Approved "([\s\S]+?)"(?:\s*\([^)]+\))?(?:\s*·\s*([\s\S]+))?$/.exec(rest);
  if (approved) {
    const title = approved[1].trim();
    const tail = approved[2]?.trim() ?? "";
    const failMatch = /^Execution failed(?::\s*([\s\S]*))?$/.exec(tail);
    if (failMatch) {
      return {
        kind: "approval",
        status: "failed",
        primary: title,
        detail: failMatch[1]?.trim() || undefined,
      };
    }
    const resultMatch = /^Result:\s*([\s\S]*)$/.exec(tail);
    const detail = resultMatch
      ? resultMatch[1].trim() || undefined
      : tail && tail !== "Executed on server"
        ? tail
        : undefined;
    return { kind: "approval", status: "approved", primary: title, detail };
  }
  const rejected = /^Rejected "([\s\S]+?)"(?:\s*\([^)]+\))?(?:\s*·\s*Reason:\s*([\s\S]+))?$/.exec(rest);
  if (rejected) {
    const reason = rejected[2]?.trim();
    return {
      kind: "approval",
      status: "rejected",
      primary: rejected[1].trim(),
      detail: reason || undefined,
      detailKind: reason ? "reason" : undefined,
    };
  }
  return null;
}

export function parseApprovalReceipt(content: string): ParsedApprovalReceipt | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  if (ZH_DECISION_PREFIX_RE.test(trimmed)) {
    const rest = trimmed.replace(ZH_DECISION_PREFIX_RE, "");
    return parseZhDecision(rest) ?? { kind: "decision", status: "decided", primary: rest };
  }
  if (ZH_APPROVAL_PREFIX_RE.test(trimmed)) {
    const rest = trimmed.replace(ZH_APPROVAL_PREFIX_RE, "");
    return (
      parseZhApproval(rest) ?? {
        kind: "approval",
        status: /执行失败/.test(rest) ? "failed" : "approval",
        primary: rest,
      }
    );
  }
  if (EN_DECISION_PREFIX_RE.test(trimmed)) {
    const rest = trimmed.replace(EN_DECISION_PREFIX_RE, "");
    return parseEnDecision(rest) ?? { kind: "decision", status: "decided", primary: rest };
  }
  if (EN_APPROVAL_PREFIX_RE.test(trimmed)) {
    const rest = trimmed.replace(EN_APPROVAL_PREFIX_RE, "");
    return (
      parseEnApproval(rest) ?? {
        kind: "approval",
        status: /Execution failed/.test(rest) ? "failed" : "approval",
        primary: rest,
      }
    );
  }
  return null;
}

/**
 * Classifies whether a generic plain system message is long enough to render as a
 * left-aligned 10px flat notice block instead of a quiet centered single-line note.
 */
export function isLongSystemMessage(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\n")) return true;
  let units = 0;
  for (const ch of trimmed) {
    units += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
    if (units > 36) return true;
  }
  return false;
}
