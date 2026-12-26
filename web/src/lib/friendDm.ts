import type { Message } from "./api/topicsTypes.ts";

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
  const isFriend =
    Boolean(m.peerTopicId?.startsWith("friend:")) ||
    m.eventMeta?.eventType === "friend_message";
  if (!isFriend) return null;

  const friendDeviceId = extractFriendDeviceId(m);
  if (!friendDeviceId) return null;

  const { threadId, via, catName } = parseFriendEventTopicKey(m.eventMeta?.topicKey);
  const friendName = (m.eventMeta?.sourceName ?? "").trim();
  const text = extractFriendOutboundBody(m.content);

  return {
    friendDeviceId,
    friendName,
    targetCat: catName,
    via,
    threadId: threadId || undefined,
    offline: via === "offline",
    text,
    peerTitle: (m.peerTopicTitle ?? "").trim(),
  };
}

/** True when a later user-direct message in the topic already delivered the same payload. */
export function isHumanDirectAlreadyResent(
  messages: readonly Message[],
  messageId: string,
  info: HumanDirectOutboundInfo,
): boolean {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return false;
  for (let i = idx + 1; i < messages.length; i += 1) {
    const later = messages[i];
    const laterInfo = resolveHumanDirectOutboundInfo(later);
    if (!laterInfo || laterInfo.offline) continue;
    if (laterInfo.friendDeviceId !== info.friendDeviceId) continue;
    if (info.threadId && laterInfo.threadId && laterInfo.threadId !== info.threadId) continue;
    if (laterInfo.text.trim() === info.text.trim()) return true;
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
    const originals = messages[index]?.attachments ?? [];
    const delivered = later.attachments ?? [];
    if (
      originals.length === delivered.length &&
      originals.every((a, i) => a.name === delivered[i].name && a.size === delivered[i].size)
    ) return true;
  }
  return false;
}
