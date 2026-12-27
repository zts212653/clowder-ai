import { dispatchByline } from "./messagePresentation.ts";
import { tr } from "./i18n.ts";
import { buildTopicMarkdownLink, formatMessageChipFallbackLabel } from "./topicLink.ts";

export type QuoteSource =
  | {
      kind: "message";
      topicId: string;
      messageId: string;
      senderLabel?: string;
      seq?: number;
    }
  | {
      kind: "file";
      fileRef: string;
    }
  | {
      kind: "work";
      workToken: string;
    }
  | {
      kind: "plain";
    };

export interface QuotePopoverRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface QuotePopoverPosition {
  top: number;
  left: number;
  placement: "above" | "below";
}

/**
 * Normalizes selected prose into clean lines suitable for a Markdown blockquote:
 * unifies line endings and trims leading/trailing blank lines while preserving
 * internal indentation and paragraph breaks.
 */
export function normalizeSelectedQuoteText(raw: string): string {
  if (!raw) return "";
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  let end = lines.length - 1;
  while (start <= end && lines[start].trim() === "") start += 1;
  while (end >= start && lines[end].trim() === "") end -= 1;
  if (start > end) return "";
  return lines
    .slice(start, end + 1)
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
}

function wrapInlineBackticks(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed;
  }
  return trimmed.includes("`") ? trimmed : `\`${trimmed}\``;
}

export function buildQuoteSourceHeader(source: QuoteSource): string {
  if (source.kind === "message") {
    const sender = source.senderLabel?.trim() || "";
    const seqPart = typeof source.seq === "number" && source.seq > 0 ? `#${source.seq}` : "";
    const label =
      sender && seqPart
        ? `${sender} ${seqPart}`
        : sender || seqPart || formatMessageChipFallbackLabel();
    return buildTopicMarkdownLink(source.topicId, label, source.messageId);
  }
  if (source.kind === "file") {
    return wrapInlineBackticks(source.fileRef);
  }
  if (source.kind === "work") {
    return wrapInlineBackticks(source.workToken);
  }
  return "";
}

/**
 * Formats selected text and an optional source anchor into a Markdown blockquote
 * followed by a blank line so the caret lands ready for the user's reply.
 */
export function formatSelectionQuote(selectedText: string, source: QuoteSource): string {
  const normalized = normalizeSelectedQuoteText(selectedText);
  if (!normalized) return "";
  const header = buildQuoteSourceHeader(source);
  const bodyLines = normalized.split("\n").map((line) => (line.length > 0 ? `> ${line}` : ">"));
  const lines = header ? [`> ${header}`, ...bodyLines] : bodyLines;
  return `${lines.join("\n")}\n\n`;
}

/**
 * Returns the exact suffix to append to `currentText` so a new quote block starts on
 * a fresh paragraph without accumulating extra blank lines.
 */
export function formatQuoteBlockAppendText(currentText: string, quoteBlock: string): string {
  if (!quoteBlock) return "";
  if (!currentText) return quoteBlock;
  if (currentText.endsWith("\n\n")) return quoteBlock;
  if (currentText.endsWith("\n")) return `\n${quoteBlock}`;
  return `\n\n${quoteBlock}`;
}

export function appendQuoteBlockToDraftText(currentText: string, quoteBlock: string): string {
  const suffix = formatQuoteBlockAppendText(currentText, quoteBlock);
  return suffix ? `${currentText}${suffix}` : currentText;
}

export function computeQuotePopoverPosition(
  rect: QuotePopoverRect,
  viewport: { width: number; height: number },
  popoverSize = { width: 84, height: 32 },
): QuotePopoverPosition {
  const margin = 10;
  const gap = 8;
  const topClearance = 48;
  const halfW = popoverSize.width / 2;
  const centerX = rect.left + rect.width / 2;
  const minLeft = Math.min(viewport.width / 2, margin + halfW);
  const maxLeft = Math.max(minLeft, viewport.width - margin - halfW);
  const left = Math.round(Math.max(minLeft, Math.min(maxLeft, centerX)));

  const canPlaceAbove = rect.top >= popoverSize.height + gap + topClearance;
  if (canPlaceAbove) {
    const top = Math.round(Math.min(viewport.height - margin, rect.top - gap));
    return { top, left, placement: "above" };
  }
  const top = Math.round(
    Math.max(margin, Math.min(viewport.height - popoverSize.height - margin, rect.bottom + gap)),
  );
  return { top, left, placement: "below" };
}

export interface QuoteSenderMessageLike {
  seq?: number;
  channel?: string;
  senderType: string;
  senderName?: string;
  agentId?: string;
  eventMeta?: { sourceName?: string; sourceId?: string };
  scheduleMeta?: { scheduleName?: string };
}

export function resolveChatMessageSenderLabel(
  m: QuoteSenderMessageLike,
  agentMap: ReadonlyMap<string, { displayName?: string; name?: string }>,
  selfName?: string,
): string {
  if (m.senderType === "user") {
    return dispatchByline(m)?.original || selfName?.trim() || m.senderName?.trim() || tr("我", "Me");
  }
  if (m.senderType === "agent") {
    const ag = m.agentId ? agentMap.get(m.agentId) : undefined;
    return (
      ag?.displayName?.trim() ||
      ag?.name?.trim() ||
      m.senderName?.trim() ||
      m.agentId?.trim() ||
      tr("成员", "Member")
    );
  }
  if (m.senderType === "event") {
    return (
      m.eventMeta?.sourceName?.trim() ||
      m.eventMeta?.sourceId?.trim() ||
      m.senderName?.trim() ||
      tr("外部事件", "Event")
    );
  }
  if (m.senderType === "schedule") {
    return (
      m.scheduleMeta?.scheduleName?.trim() ||
      m.senderName?.trim() ||
      tr("定时任务", "Schedule")
    );
  }
  return m.senderName?.trim() || tr("系统", "System");
}

export function resolveCodeLineRange(
  startLineNo: number | null,
  endLineNo: number | null,
): { start: number; end: number } | null {
  const validStart = typeof startLineNo === "number" && startLineNo > 0 ? startLineNo : null;
  const validEnd = typeof endLineNo === "number" && endLineNo > 0 ? endLineNo : null;
  if (validStart !== null && validEnd !== null) {
    return { start: Math.min(validStart, validEnd), end: Math.max(validStart, validEnd) };
  }
  const single = validStart ?? validEnd;
  return single !== null ? { start: single, end: single } : null;
}

export function formatCodeSelectionFileRef(
  basePath: string,
  lineRange: { start: number; end: number } | null,
): string {
  const clean = basePath.trim();
  if (!clean) return "";
  if (!lineRange) return clean;
  return lineRange.end > lineRange.start
    ? `${clean}:${lineRange.start}-${lineRange.end}`
    : `${clean}:${lineRange.start}`;
}
