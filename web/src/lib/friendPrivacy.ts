import { FRIEND_TOPIC_EXTERNAL_KEY_PREFIX, type Agent, type Message, type Topic } from "./api/topicsTypes.ts";

/** Extracts friend device ID from a dedicated 1v1 friend topic's externalKey. */
export function extractFriendDeviceIdFromTopic(
  topic: Pick<Topic, "externalKey"> | null | undefined,
): string {
  const key = topic?.externalKey?.trim() ?? "";
  if (key.startsWith(FRIEND_TOPIC_EXTERNAL_KEY_PREFIX)) {
    return key.slice(FRIEND_TOPIC_EXTERNAL_KEY_PREFIX.length).trim();
  }
  if (key.startsWith("friend:")) {
    return key.slice("friend:".length).trim();
  }
  return "";
}

export const MAX_SHARE_NOTE_RUNES = 200;
export function countUnicodeRunes(text: string): number {
  return Array.from(text).length;
}

export function sanitizeShareNoteInput(raw: string): string {
  return raw.replace(/\r\n?|\n/g, " ").replace(/\p{Cc}/gu, "");
}

/** Canonical normalization before saving (matches backend NormalizeShareNote). */
export function normalizeShareNoteForSave(raw: string): string {
  return sanitizeShareNoteInput(raw).trim();
}

export function effectiveReplyPolicy(value?: string) {
  return value === "auto" ? "auto" : "ask_before_send";
}

export function parseFriendDeviceIdFromPeerTopic(peer?: string) {
  return peer?.startsWith("friend:") ? peer.slice(7).trim() : "";
}

export function parseOwnedDeviceIdFromPeerTopic(peer?: string) {
  return peer?.startsWith("device:") ? peer.slice(7).trim() : "";
}

export function isFriendDMMessage(m: Pick<Message, "peerTopicId" | "eventMeta">) {
  return !!parseFriendDeviceIdFromPeerTopic(m.peerTopicId) || m.eventMeta?.eventType === "friend_message";
}

export function isDeviceDMMessage(m: Pick<Message, "peerTopicId" | "eventMeta">) {
  return !!parseOwnedDeviceIdFromPeerTopic(m.peerTopicId) || m.eventMeta?.eventType === "device_message";
}

export function isFlatFriendTopicMessage(
  m: Pick<Message, "channel" | "senderType" | "peerTopicId" | "eventMeta">,
  key?: string,
) {
  if (!key?.startsWith("clowder:friend:")) return false;
  if (m.channel !== "dm") {
    // Keep human direct-send messages on UserMessageRow (preserves direct styling, resend, and local-cat relay).
    if (m.senderType === "user") return false;
    return m.eventMeta?.eventType === "friend_message";
  }
  return !!parseFriendDeviceIdFromPeerTopic(m.peerTopicId) && key === "clowder:" + m.peerTopicId;
}

/** Return the local agent for outbound friend glass-box rows; never attach a local avatar to incoming messages. */
export function resolveFriendOutboundAvatar(
  m: Pick<Message, "channel" | "peerDirection" | "agentId">,
  agentMap: ReadonlyMap<string, Agent>,
): Agent | undefined {
  const isIncoming = m.channel !== "dm" || m.peerDirection === "in";
  if (isIncoming || !m.agentId) return undefined;
  return agentMap.get(m.agentId);
}

/** Idempotently place a friend topic at the front of the mobile topic list before selecting it. */
export function upsertFriendTopic(prev: readonly Topic[], topic: Topic): Topic[] {
  return [topic, ...prev.filter((t) => t.id !== topic.id)];
}

/** Apply a lazily ensured friend topic only when the active host matches the host that initiated the request. */
export function openFriendTopicIfHostActive({
  requestHostId,
  activeHostId,
  topic,
  setTopics,
  selectTopic,
}: {
  requestHostId: string;
  activeHostId: string;
  topic: Topic;
  setTopics: (updater: (prev: Topic[]) => Topic[]) => void;
  selectTopic: (topicId: string) => void;
}): boolean {
  if (requestHostId !== activeHostId) return false;
  setTopics((prev) => upsertFriendTopic(prev, topic));
  selectTopic(topic.id);
  return true;
}
