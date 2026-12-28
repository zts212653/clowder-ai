import {
  isFriendTopic,
  isSocialFriendMailTopic,
  type CatGroupSnapshot,
  type CatGroupView,
  type FriendView,
  type GroupWorkingEvent,
  type Locale,
  type Topic,
} from "./api.ts";
import {
  effectiveReplyPolicy,
  extractFriendDeviceIdFromFriendThreadTopic,
  extractFriendDeviceIdFromTopic,
} from "./friendPrivacy.ts";
import { tr } from "./i18n.ts";
import {
  buildSidebarSocialItems,
  resolveDirectFriendPeer,
  stripFriendTitlePrefix,
  type SidebarSocialItem,
} from "./sidebarCatGroups.ts";

export type MobileFriendsSubTab = "chats" | "groups" | "friends" | "requests";

export interface MobileSocialConversationItem extends SidebarSocialItem {
  displayName: string;
  friendDeviceId: string;
}

export interface MobileFriendsBadgeSummary {
  total: number;
  unreadMessages: number;
  incomingRequests: number;
  hasAttention: boolean;
}

/**
 * Builds the WeChat-style unified mobile conversation list for cat groups, 1:1 friend
 * chats, and unassigned incoming cat-friend mail threads, reusing `buildSidebarSocialItems`
 * so pinned items stay on top and active conversations float immediately to the top.
 */
export function buildMobileSocialConversations(args: {
  groups: readonly CatGroupView[];
  topics: readonly Topic[];
  friends: readonly FriendView[];
  myDeviceId?: string;
  topicPendingCounts?: ReadonlyMap<string, number>;
  activeTopicId?: string | null;
}): MobileSocialConversationItem[] {
  const activeTopics = args.topics.filter((t) => !t.archived);
  const topicsById = new Map<string, Topic>(activeTopics.map((t) => [t.id, t]));
  const friendTopics = activeTopics.filter((t) => isFriendTopic(t));
  const friendMailTopics = activeTopics.filter((t) => isSocialFriendMailTopic(t));
  const friendsByDeviceId = new Map<string, FriendView>(
    args.friends.map((f) => [f.deviceId, f]),
  );

  const items = buildSidebarSocialItems({
    groups: args.groups,
    friendTopics,
    friendMailTopics,
    myDeviceId: args.myDeviceId,
    friendPrefix: "",
    friendsByDeviceId,
    topicsById,
    topicPendingCounts: args.topicPendingCounts,
    activeTopicId: args.activeTopicId ?? null,
    isTopicSelectionAllowed: Boolean(args.activeTopicId),
  });

  return items.map((item) => {
    const directPeer =
      item.kind === "group" && item.group && item.isDirect
        ? resolveDirectFriendPeer(item.group, args.myDeviceId, friendsByDeviceId)
        : null;
    const friendDeviceId =
      item.friendDeviceId ||
      (item.kind === "friend"
        ? (item.friend?.deviceId ?? (item.topic ? extractFriendDeviceIdFromTopic(item.topic) : ""))
        : item.kind === "mail"
          ? (item.friend?.deviceId ?? (item.topic ? extractFriendDeviceIdFromFriendThreadTopic(item.topic) : ""))
          : (directPeer?.deviceId ?? ""));
    const displayName =
      item.kind === "friend"
        ? item.friend?.name?.trim() || stripFriendTitlePrefix(item.name)
        : item.kind === "mail"
          ? item.name
          : directPeer?.label || item.name;
    return {
      ...item,
      friend: item.friend ?? directPeer?.friend,
      displayName,
      friendDeviceId,
    };
  });
}

export function computeMobileFriendsBadge(
  conversations: readonly Pick<MobileSocialConversationItem, "unread" | "hasAttention">[],
  incomingRequests: number,
): MobileFriendsBadgeSummary {
  let unreadMessages = 0;
  let hasAttention = incomingRequests > 0;
  for (const item of conversations) {
    unreadMessages += Math.max(0, item.unread || 0);
    if (item.hasAttention) hasAttention = true;
  }
  const safeIncoming = Math.max(0, incomingRequests || 0);
  return {
    total: unreadMessages + safeIncoming,
    unreadMessages,
    incomingRequests: safeIncoming,
    hasAttention,
  };
}

/**
 * Formats an ISO timestamp in compact WeChat conversation list style:
 * today -> HH:mm, yesterday -> 昨天/Yesterday, same year -> M/D, older -> YYYY/M/D.
 */
export function formatWeChatTime(
  iso: string | undefined,
  locale?: Locale,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const d = new Date(t);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfTarget) / 86_400_000);

  if (dayDiff === 0) {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  if (dayDiff === 1) {
    return tr("昨天", "Yesterday", locale);
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function filterMobileConversations(
  items: readonly MobileSocialConversationItem[],
  query: string,
): MobileSocialConversationItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((item) => {
    if (item.displayName.toLowerCase().includes(q) || item.name.toLowerCase().includes(q)) {
      return true;
    }
    if ((item.topic?.statusNote ?? "").toLowerCase().includes(q)) return true;
    if ((item.topic?.needsReplyNote ?? "").toLowerCase().includes(q)) return true;
    if (item.group) {
      return item.group.members.some(
        (m) =>
          m.displayName.toLowerCase().includes(q) ||
          m.cats.some((c) => c.name.toLowerCase().includes(q)),
      );
    }
    if (item.friend) {
      if (item.friend.name.toLowerCase().includes(q)) return true;
      return item.friend.cats.some((c) => c.name.toLowerCase().includes(q));
    }
    return false;
  });
}

export function filterMobileFriends(
  friends: readonly FriendView[],
  query: string,
  autoOnly: boolean,
): FriendView[] {
  const q = query.trim().toLowerCase();
  return friends.filter((f) => {
    if (autoOnly && effectiveReplyPolicy(f.replyPolicy) !== "auto") return false;
    if (!q) return true;
    return (
      f.name.toLowerCase().includes(q) ||
      (f.deviceName ?? "").toLowerCase().includes(q) ||
      f.cats.some((c) => c.name.toLowerCase().includes(q))
    );
  });
}

export function applyGroupWorkingUpdate(
  snapshot: CatGroupSnapshot | null,
  event: GroupWorkingEvent,
): CatGroupSnapshot | null {
  if (!snapshot) return snapshot;
  let changed = false;
  const groups = snapshot.groups.map((g) => {
    if (g.id !== event.groupId) return g;
    changed = true;
    return { ...g, working: event.working };
  });
  return changed ? { ...snapshot, groups } : snapshot;
}
