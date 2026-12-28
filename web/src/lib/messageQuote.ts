import type {
  Agent,
  Attachment,
  CatGroupMember,
  Locale,
  Message,
  MessageQuote,
} from "./api.ts";
import { tr } from "./i18n.ts";
import { classifyTimelineMessage } from "./messagePresentation.ts";
import { resolveChatMessageSenderLabel } from "./selectionQuote.ts";

const MAX_QUOTE_SNIPPET_CHARS = 140;

function compactQuoteText(raw: string, maxChars = MAX_QUOTE_SNIPPET_CHARS): string {
  const flat = raw
    .replace(/```[\s\S]*?```/g, (block) => {
      const firstLine = block
        .replace(/^```[^\n]*\n?/, "")
        .replace(/```$/, "")
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean);
      return firstLine ? `[code] ${firstLine}` : "[code]";
    })
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  return `${chars.slice(0, maxChars).join("").trim()}…`;
}

function detectAttKind(atts?: readonly Attachment[]): MessageQuote["attKind"] {
  if (!atts || atts.length === 0) return "";
  for (const a of atts) {
    if (a.isSticker) return "sticker";
    if (a.isImage) return "image";
  }
  return "file";
}

function parseGroupHubSeq(m: Pick<Message, "eventMeta">): number {
  const tk = m.eventMeta?.topicKey?.trim() ?? "";
  if (!tk.startsWith("group_seq:")) return 0;
  const n = Number.parseInt(tk.slice("group_seq:".length), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export interface BuildQuoteOptions {
  agentMap?: ReadonlyMap<string, Agent>;
  groupMembers?: readonly CatGroupMember[];
  myDeviceId?: string;
  selfName?: string;
  topicExternalKey?: string;
  locale?: Locale;
  selectedText?: string;
}

/**
 * Builds a clean structured `MessageQuote` from any timeline message (normal work topic,
 * 1:1 friend chat, or multi-person cat group) covering text, code, images, stickers, and files.
 */
export function buildQuoteFromMessage(
  msg: Message,
  opts: BuildQuoteOptions = {},
): MessageQuote {
  const classified = classifyTimelineMessage(msg, {
    agentMap: opts.agentMap,
    topicExternalKey: opts.topicExternalKey,
    groupMembers: opts.groupMembers,
    locale: opts.locale,
  });
  const extKey = opts.topicExternalKey?.trim() ?? "";
  const isPeerRoom =
    Boolean(opts.groupMembers && opts.groupMembers.length > 0) ||
    extKey.startsWith("clowder:group:") ||
    extKey.startsWith("clowder:friend:");
  const isGroupLike = isPeerRoom;
  const groupMsgId = msg.eventMeta?.externalId?.trim() || undefined;
  const hubSeq = parseGroupHubSeq(msg);
  // Peer rooms (Cat Groups & 1:1 friend chats) never use local SQLite msg.seq as a cross-host anchor.
  const seq = isPeerRoom
    ? hubSeq > 0
      ? hubSeq
      : undefined
    : hubSeq > 0
      ? hubSeq
      : msg.seq > 0
        ? msg.seq
        : undefined;
  const attKind = detectAttKind(msg.attachments);
  const rawSnippet = opts.selectedText?.trim() || msg.content?.trim() || "";
  let snippet = compactQuoteText(rawSnippet);
  if (!snippet && msg.attachments && msg.attachments.length > 0) {
    snippet = msg.attachments[0].name?.trim() || "";
  }

  if (classified.kind === "group_cat") {
    return {
      messageId: msg.id,
      ...(groupMsgId ? { groupMsgId } : {}),
      ...(seq ? { seq } : {}),
      senderKind: "cat",
      ...(classified.group.deviceId ? { senderDeviceId: classified.group.deviceId } : {}),
      senderName: classified.group.ownerName,
      catName: classified.group.catName,
      ...(snippet ? { snippet } : {}),
      ...(attKind ? { attKind } : {}),
    };
  }
  if (classified.kind === "group_human") {
    return {
      messageId: msg.id,
      ...(groupMsgId ? { groupMsgId } : {}),
      ...(seq ? { seq } : {}),
      senderKind: "human",
      ...(classified.group.deviceId ? { senderDeviceId: classified.group.deviceId } : {}),
      senderName: classified.group.ownerName,
      ...(snippet ? { snippet } : {}),
      ...(attKind ? { attKind } : {}),
    };
  }
  if (classified.kind === "user") {
    const myName = opts.selfName?.trim() || msg.senderName?.trim() || tr("我", "Me", opts.locale);
    return {
      messageId: msg.id,
      ...(groupMsgId ? { groupMsgId } : {}),
      ...(seq ? { seq } : {}),
      senderKind: "human",
      ...(isGroupLike && opts.myDeviceId ? { senderDeviceId: opts.myDeviceId } : {}),
      senderName: myName,
      ...(snippet ? { snippet } : {}),
      ...(attKind ? { attKind } : {}),
    };
  }
  if (classified.kind === "agent") {
    const ag = msg.agentId ? opts.agentMap?.get(msg.agentId) : undefined;
    const catName =
      ag?.displayName?.trim() ||
      ag?.name?.trim() ||
      msg.senderName?.trim() ||
      msg.agentId?.trim() ||
      tr("成员", "Member", opts.locale);
    if (isGroupLike) {
      return {
        messageId: msg.id,
        ...(groupMsgId ? { groupMsgId } : {}),
        ...(seq ? { seq } : {}),
        senderKind: "cat",
        ...(opts.myDeviceId ? { senderDeviceId: opts.myDeviceId } : {}),
        senderName: opts.selfName?.trim() || tr("我", "Me", opts.locale),
        catName,
        ...(snippet ? { snippet } : {}),
        ...(attKind ? { attKind } : {}),
      };
    }
    return {
      messageId: msg.id,
      ...(seq ? { seq } : {}),
      senderKind: "agent",
      senderName: catName,
      ...(snippet ? { snippet } : {}),
      ...(attKind ? { attKind } : {}),
    };
  }

  const label = resolveChatMessageSenderLabel(
    msg,
    opts.agentMap ?? new Map(),
    opts.selfName,
  );
  const senderKind: MessageQuote["senderKind"] =
    classified.kind === "event"
      ? "event"
      : classified.kind === "schedule"
        ? "schedule"
        : classified.kind === "system"
          ? "system"
          : "human";
  return {
    messageId: msg.id,
    ...(groupMsgId ? { groupMsgId } : {}),
    ...(seq ? { seq } : {}),
    senderKind,
    senderName: label,
    ...(snippet ? { snippet } : {}),
    ...(attKind ? { attKind } : {}),
  };
}

export interface QuoteDisplayInfo {
  senderLabel: string;
  previewText: string;
  attKind: MessageQuote["attKind"];
}

export function resolveQuoteDisplay(
  quote: MessageQuote,
  groupMembers?: readonly CatGroupMember[],
  locale?: Locale,
): QuoteDisplayInfo {
  const matchedMember = quote.senderDeviceId
    ? groupMembers?.find((m) => m.deviceId === quote.senderDeviceId)
    : undefined;
  const ownerName = matchedMember?.displayName?.trim() || quote.senderName?.trim() || "";
  const catName = quote.catName?.trim() || "";
  let senderLabel = ownerName;
  if (quote.senderKind === "cat" && catName) {
    senderLabel = ownerName ? `${ownerName} · ${catName}` : catName;
  }
  if (!senderLabel) {
    senderLabel = tr("原消息", "Message", locale);
  }

  const attKind = quote.attKind ?? "";
  let previewText = quote.snippet?.trim() || "";
  if (attKind === "sticker") {
    previewText = previewText
      ? `${tr("[表情]", "[Sticker]", locale)} ${previewText}`
      : tr("[表情]", "[Sticker]", locale);
  } else if (attKind === "image") {
    previewText = previewText
      ? `${tr("[图片]", "[Image]", locale)} ${previewText}`
      : tr("[图片]", "[Image]", locale);
  } else if (attKind === "file") {
    previewText = previewText
      ? `${tr("[文件]", "[File]", locale)} ${previewText}`
      : tr("[文件]", "[File]", locale);
  }
  if (!previewText) {
    previewText = tr("引用了一条消息", "Quoted a message", locale);
  }
  return { senderLabel, previewText, attKind };
}

/**
 * Resolves a quote to an existing local message ID in the loaded timeline so clicking
 * the quote bar can jump and highlight the original message across devices.
 */
export function resolveQuoteJumpTargetId(
  quote: MessageQuote | undefined,
  messageById?: ReadonlyMap<string, Message>,
  orderedMessages?: readonly Message[],
): string | null {
  if (!quote) return null;
  if (quote.messageId) {
    if (messageById?.has(quote.messageId)) return quote.messageId;
    if (orderedMessages?.some((m) => m.id === quote.messageId)) return quote.messageId;
  }
  if (orderedMessages && orderedMessages.length > 0) {
    const gid = quote.groupMsgId?.trim() ?? "";
    if (gid) {
      const byExt = orderedMessages.find(
        (m) => m.eventMeta?.externalId?.trim() === gid,
      );
      if (byExt) return byExt.id;
      if (quote.seq && quote.seq > 0) {
        const seqKey = `group_seq:${quote.seq}`;
        const byGroupSeq = orderedMessages.find(
          (m) => m.eventMeta?.topicKey?.trim() === seqKey,
        );
        // Never downgrade a mismatched global GroupMsgID to a message carrying a different ExternalID.
        if (byGroupSeq && !byGroupSeq.eventMeta?.externalId?.trim()) {
          return byGroupSeq.id;
        }
      }
      return quote.messageId || null;
    }
    if (quote.seq && quote.seq > 0) {
      const seqKey = `group_seq:${quote.seq}`;
      const byGroupSeq = orderedMessages.find(
        (m) => m.eventMeta?.topicKey?.trim() === seqKey,
      );
      if (byGroupSeq) return byGroupSeq.id;
      const isPeerTimeline =
        Boolean(quote.senderDeviceId) ||
        orderedMessages.some(
          (m) =>
            m.eventMeta?.eventType === "group_message" ||
            m.eventMeta?.eventType === "friend_direct",
        );
      if (!isPeerTimeline) {
        const byLocalSeq = orderedMessages.find((m) => m.seq === quote.seq);
        if (byLocalSeq) return byLocalSeq.id;
      }
    }
  }
  return quote.messageId || null;
}

export function sanitizeDraftQuote(raw: unknown): MessageQuote | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const q = raw as Record<string, unknown>;
  const str = (k: string) => (typeof q[k] === "string" ? (q[k] as string).trim() : "");
  const seq = typeof q.seq === "number" && Number.isFinite(q.seq) && q.seq > 0 ? Math.floor(q.seq) : undefined;
  const messageId = str("messageId") || undefined;
  const groupMsgId = str("groupMsgId") || undefined;
  const senderDeviceId = str("senderDeviceId") || undefined;
  const senderName = str("senderName") || undefined;
  const catName = str("catName") || undefined;
  const snippet = str("snippet") || undefined;
  const rawKind = str("senderKind");
  const senderKind =
    rawKind === "human" ||
    rawKind === "cat" ||
    rawKind === "agent" ||
    rawKind === "system" ||
    rawKind === "event" ||
    rawKind === "schedule"
      ? rawKind
      : undefined;
  const rawAtt = str("attKind");
  const attKind =
    rawAtt === "image" || rawAtt === "sticker" || rawAtt === "file" ? rawAtt : undefined;
  if (!messageId && !groupMsgId && !seq && !snippet && !attKind) return undefined;
  return {
    ...(messageId ? { messageId } : {}),
    ...(groupMsgId ? { groupMsgId } : {}),
    ...(seq ? { seq } : {}),
    ...(senderKind ? { senderKind } : {}),
    ...(senderDeviceId ? { senderDeviceId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(catName ? { catName } : {}),
    ...(snippet ? { snippet } : {}),
    ...(attKind ? { attKind } : {}),
  };
}
