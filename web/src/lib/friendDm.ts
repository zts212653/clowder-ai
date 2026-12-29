import { api } from "./api.ts";
import type { Message } from "./api/topicsTypes.ts";
import { tr } from "./i18n.ts";

export interface FriendOutboundResendInfo {
  friendDeviceId: string;
  threadId?: string;
  targetCat?: string;
  text: string;
  filePaths?: string[];
  agentId?: string;
}

export interface HumanDirectOutboundInfo {
  friendDeviceId: string;
  friendName: string;
  targetCat: string;
  via: string;
  threadId?: string;
  offline: boolean;
  isDirectChat: boolean;
  text: string;
  peerTitle: string;
}

/** Parses backend encodeFriendEventTopicKeyFull format: "<threadId>|via=<via>|cat=<catName>[|src=<src>][|reply=<reply>][|auth=<auth>]". */
export function parseFriendEventTopicKey(raw?: string): {
  threadId: string;
  via: string;
  catName: string;
  src: string;
  reply: string;
  auth: string;
} {
  const parts = (raw ?? "").split("|");
  const threadId = (parts[0] ?? "").trim();
  let via = "";
  let catName = "";
  let src = "";
  let reply = "";
  let auth = "";
  for (const part of parts.slice(1)) {
    if (part.startsWith("via=")) {
      via = part.slice(4).trim().toLowerCase();
    } else if (part.startsWith("cat=")) {
      catName = part.slice(4).trim();
    } else if (part.startsWith("src=")) {
      src = part.slice(4).trim().toLowerCase();
    } else if (part.startsWith("reply=")) {
      reply = part.slice(6).trim().toLowerCase();
    } else if (part.startsWith("auth=")) {
      auth = part.slice(5).trim().toLowerCase();
    }
  }
  return { threadId, via, catName, src, reply, auth };
}

/** True only when a cross-machine friend outbound message was explicitly sent under auto-allow policy. */
export function isAutoAuthorizedFriendOutbound(
  m: Pick<Message, "channel" | "peerDirection" | "peerTopicId" | "eventMeta">,
): boolean {
  if (m.channel !== "dm" || m.peerDirection !== "out") return false;
  const isFriend =
    Boolean(m.peerTopicId?.startsWith("friend:")) ||
    m.eventMeta?.eventType === "friend_message";
  if (!isFriend) return false;
  return parseFriendEventTopicKey(m.eventMeta?.topicKey).auth === "auto";
}

/** Extracts the original outbound text, stripping the leading "【...】\n" failure header when present. */
export function extractFriendOutboundBody(content: string): string {
  const leading = content.trimStart();
  if (!leading) return "";
  if (leading.startsWith("\u3010")) {
    const nl = leading.indexOf("\n");
    if (nl > 0) {
      const firstLine = leading.slice(0, nl).trim();
      if (firstLine.endsWith("\u3011")) {
        return leading.slice(nl + 1).trim();
      }
    } else if (leading.trim().endsWith("\u3011")) {
      return "";
    }
  }
  return leading.trim();
}

/** Extracts the friend device ID from a cross-machine friend DM message. */
export function extractFriendDeviceId(dm: Pick<Message, "peerTopicId" | "eventMeta">): string {
  for (const raw of [dm.peerTopicId, dm.eventMeta?.sourceId]) {
    const s = (raw ?? "").trim();
    if (s.startsWith("friend:")) {
      const id = s.slice("friend:".length).trim();
      if (id) return id;
    }
  }
  return "";
}

/** Returns resend payload info when dm is an outgoing undelivered cross-machine friend DM, else null. */
export function resolveFriendOutboundResendInfo(dm: Message): FriendOutboundResendInfo | null {
  if (dm.peerDirection !== "out") return null;
  const isFriend =
    Boolean(dm.peerTopicId?.startsWith("friend:")) ||
    dm.eventMeta?.eventType === "friend_message";
  if (!isFriend) return null;

  const friendDeviceId = extractFriendDeviceId(dm);
  if (!friendDeviceId) return null;

  const { threadId, via, catName } = parseFriendEventTopicKey(dm.eventMeta?.topicKey);
  if (via !== "offline") return null;

  const text = extractFriendOutboundBody(dm.content);
  const filePaths = (dm.attachments ?? [])
    .map((a) => a.path?.trim() ?? "")
    .filter((p) => p.length > 0);
  if (filePaths.length !== (dm.attachments?.length ?? 0)) return null;
  if (!text && filePaths.length === 0) return null;

  return {
    friendDeviceId,
    threadId: threadId || undefined,
    targetCat: catName || undefined,
    text,
    ...(filePaths.length > 0 ? { filePaths } : {}),
    agentId: dm.agentId?.trim() || undefined,
  };
}

/** Returns human direct-send metadata when m is an outgoing user-direct friend message, else null. */
export function resolveHumanDirectOutboundInfo(m: Message): HumanDirectOutboundInfo | null {
  if (m.senderType !== "user" || m.peerDirection !== "out") return null;
  const evType = m.eventMeta?.eventType ?? "";
  const isDirectChat = evType === "friend_direct";
  const isFriend =
    isDirectChat ||
    Boolean(m.peerTopicId?.startsWith("friend:")) ||
    evType === "friend_message";
  if (!isFriend) return null;

  const friendDeviceId = extractFriendDeviceId(m);
  if (!friendDeviceId) return null;

  const { threadId, via, catName } = parseFriendEventTopicKey(m.eventMeta?.topicKey);
  const offline = via === "offline" || Boolean(m.errorText?.trim());
  // Delivered P2P 1v1 direct chat messages render as clean regular user bubbles (matching 2-person rooms);
  // only show the outbound note when offline (for one-click retry) or for legacy friend_message rows.
  if (isDirectChat && !offline) return null;

  const friendName = (m.eventMeta?.sourceName ?? "").trim();
  const text = isDirectChat ? m.content.trim() : extractFriendOutboundBody(m.content);

  return {
    friendDeviceId,
    friendName,
    targetCat: catName,
    via: offline ? "offline" : via,
    threadId: threadId || undefined,
    offline,
    isDirectChat,
    text,
    peerTitle: (m.peerTopicTitle ?? "").trim(),
  };
}

function attachmentsMatch(
  a: readonly { name: string; size: number }[] | undefined,
  b: readonly { name: string; size: number }[] | undefined,
): boolean {
  const originals = a ?? [];
  const delivered = b ?? [];
  return (
    originals.length === delivered.length &&
    originals.every((att, idx) => att.name === delivered[idx].name && att.size === delivered[idx].size)
  );
}

/** True when a later user-direct message in the topic already delivered the same payload. */
export function isHumanDirectAlreadyResent(
  messages: readonly Message[],
  messageId: string,
  info: HumanDirectOutboundInfo,
): boolean {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return false;
  const origAtts = messages[idx]?.attachments ?? [];
  if (!info.text.trim() && origAtts.length === 0) return false;
  for (let i = idx + 1; i < messages.length; i += 1) {
    const later = messages[i];
    if (later.senderType !== "user" || later.peerDirection !== "out") continue;
    if (extractFriendDeviceId(later) !== info.friendDeviceId) continue;
    const laterMeta = parseFriendEventTopicKey(later.eventMeta?.topicKey);
    if (laterMeta.via === "offline" || Boolean(later.errorText?.trim())) continue;
    if (info.threadId && laterMeta.threadId && laterMeta.threadId !== info.threadId) continue;
    const laterText =
      later.eventMeta?.eventType === "friend_direct"
        ? later.content.trim()
        : extractFriendOutboundBody(later.content).trim();
    if (laterText !== info.text.trim()) continue;
    if (!attachmentsMatch(origAtts, later.attachments)) continue;
    return true;
  }
  return false;
}

/** True when a later outgoing DM in the same group already delivered the same payload. */
export function isFriendOutboundAlreadyResent(
  messages: readonly Message[],
  index: number,
  info: FriendOutboundResendInfo,
): boolean {
  for (let i = index + 1; i < messages.length; i += 1) {
    const later = messages[i];
    if (later.peerDirection !== "out") continue;
    if (extractFriendDeviceId(later) !== info.friendDeviceId) continue;
    const meta = parseFriendEventTopicKey(later.eventMeta?.topicKey);
    if (meta.via === "offline") continue;
    if (info.threadId && meta.threadId && meta.threadId !== info.threadId) continue;
    if (later.content.trim() !== info.text) continue;
    if (attachmentsMatch(messages[index]?.attachments, later.attachments)) return true;
  }
  return false;
}

/** Resends an offline user-direct friend message via direct-chat POST or friend DM API. */
export async function resendHumanDirectMessage(
  topicId: string,
  m: Pick<Message, "attachments">,
  info: HumanDirectOutboundInfo,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const attachmentIds = (m.attachments ?? [])
    .map((a) => a.id?.trim() ?? "")
    .filter((id) => id.length > 0);
  try {
    if (info.isDirectChat) {
      const res = await api.postMessage(
        topicId,
        info.text,
        attachmentIds.length > 0 ? { attachmentIds } : undefined,
      );
      if (!res.message?.errorText) return { ok: true };
      return {
        ok: false,
        error: res.message.errorText || tr("对方当前仍离线，消息未送达", "Friend is still offline"),
      };
    }
    const res = await api.sendFriendMessage({
      friend: info.friendDeviceId,
      cat: info.targetCat || undefined,
      text: info.text,
      displayContent: info.text,
      threadId: info.threadId,
      topicId,
      directHuman: true,
    });
    if (res.delivered) return { ok: true };
    return {
      ok: false,
      error: res.error || tr("对方当前仍离线，消息未送达", "Friend is still offline"),
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : tr("重发失败，请稍后重试", "Resend failed, please try again"),
    };
  }
}
