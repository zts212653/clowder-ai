import type { FriendView } from "./api/friends.ts";
import {
  FRIEND_TOPIC_EXTERNAL_KEY_PREFIX,
  GROUP_TOPIC_EXTERNAL_KEY_PREFIX,
  isFriendTopic,
  type Agent,
  type Message,
  type Topic,
} from "./api/topicsTypes.ts";

export const FRIEND_THREAD_TOPIC_EXTERNAL_KEY_PREFIX = "clowder:friend-thread:";

/** True when a topic is a per-thread incoming cat-to-cat collaboration topic (`clowder:friend-thread:*`). */
export function isFriendThreadTopic(
  topic: Pick<Topic, "externalKey"> | null | undefined,
): boolean {
  const key = topic?.externalKey?.trim() ?? "";
  return key.startsWith(FRIEND_THREAD_TOPIC_EXTERNAL_KEY_PREFIX);
}

/** True when a topic is a 1v1 friend chat (`clowder:friend:*`) or cat group (`clowder:group:*`) hosted in the standalone Friends & Groups hub. */
export function isSocialChatTopic(
  topic: Pick<Topic, "externalKey"> | null | undefined,
): boolean {
  const key = topic?.externalKey?.trim() ?? "";
  return key.startsWith(GROUP_TOPIC_EXTERNAL_KEY_PREFIX) || isFriendTopic(topic);
}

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

/** Extracts peer device ID from an incoming cat-friend thread topic (`clowder:friend-thread:<deviceId>:<threadId>`). */
export function extractFriendDeviceIdFromFriendThreadTopic(
  topic: Pick<Topic, "externalKey"> | null | undefined,
): string {
  const key = topic?.externalKey?.trim() ?? "";
  if (!key.startsWith(FRIEND_THREAD_TOPIC_EXTERNAL_KEY_PREFIX)) return "";
  const rest = key.slice(FRIEND_THREAD_TOPIC_EXTERNAL_KEY_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return "";
  return rest.slice(0, sep).trim();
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

export type FriendThreadPeer =
  | { kind: "none" }
  | { kind: "loading"; deviceId: string }
  | { kind: "removed"; deviceId: string }
  | { kind: "friend"; deviceId: string; friend: FriendView; name: string; online: boolean };

/** Resolves the peer friend metadata for an incoming cat-friend thread topic (`clowder:friend-thread:*`). */
export function resolveFriendThreadPeer(
  topic: Pick<Topic, "externalKey"> | null | undefined,
  friends: readonly FriendView[] | ReadonlyMap<string, FriendView> | null | undefined,
): FriendThreadPeer {
  const deviceId = extractFriendDeviceIdFromFriendThreadTopic(topic);
  if (!deviceId) return { kind: "none" };
  if (friends == null) return { kind: "loading", deviceId };
  const friend = Array.isArray(friends)
    ? friends.find((f) => f.deviceId === deviceId)
    : (friends as ReadonlyMap<string, FriendView>).get(deviceId);
  if (!friend) return { kind: "removed", deviceId };
  const name =
    friend.name.trim() ||
    friend.deviceName?.trim() ||
    friend.friendId?.trim() ||
    deviceId;
  return { kind: "friend", deviceId, friend, name, online: friend.status !== "offline" };
}

export function formatOpenFriendChatError(
  err: unknown,
  L: (zh: string, en: string) => string,
): string {
  const msg = err instanceof Error ? err.message.trim() : "";
  if (/friend not found/i.test(msg)) {
    return L("该好友已移除，无法打开对话", "This friend was removed and can't be opened.");
  }
  return msg || L("打开好友对话失败，请重试", "Failed to open friend chat. Please try again.");
}

export interface FriendChatOpenerDeps {
  ensureFriendTopic: (deviceId: string) => Promise<Topic>;
  getActiveHostId: () => string;
  onOpened: (
    topic: Topic,
    requestHostId: string,
    isCurrent: () => boolean,
    sourceTopicId?: string,
  ) => void | Promise<void>;
  onError?: (err: unknown) => void;
  onBusyChange?: (deviceId: string | null) => void;
}

/** Latest-wins friend 1v1 opener: dedupes same-recipient clicks while letting a newer recipient or host switch supersede. */
export function createFriendChatOpener(deps: FriendChatOpenerDeps) {
  let seq = 0;
  let inFlight: { seq: number; hostId: string; deviceId: string; sourceTopicId?: string } | null = null;

  return {
    async open(deviceId: string, sourceTopicId?: string): Promise<boolean> {
      const cleanId = deviceId.trim();
      if (!cleanId) return false;
      const cleanSourceId = sourceTopicId?.trim() || undefined;
      const requestHostId = deps.getActiveHostId();
      if (inFlight && inFlight.hostId === requestHostId && inFlight.deviceId === cleanId) {
        if (cleanSourceId) inFlight.sourceTopicId = cleanSourceId;
        return false;
      }
      const mySeq = ++seq;
      const isCurrent = () => inFlight?.seq === mySeq && deps.getActiveHostId() === requestHostId;
      const current = { seq: mySeq, hostId: requestHostId, deviceId: cleanId, sourceTopicId: cleanSourceId };
      inFlight = current;
      deps.onBusyChange?.(cleanId);
      try {
        const topic = await deps.ensureFriendTopic(cleanId);
        if (!isCurrent()) return false;
        await deps.onOpened(topic, requestHostId, isCurrent, current.sourceTopicId);
        return isCurrent();
      } catch (err) {
        if (isCurrent()) deps.onError?.(err);
        return false;
      } finally {
        if (inFlight?.seq === mySeq) {
          inFlight = null;
          deps.onBusyChange?.(null);
        }
      }
    },
    reset() {
      seq++;
      if (inFlight !== null) {
        inFlight = null;
        deps.onBusyChange?.(null);
      }
    },
  };
}
