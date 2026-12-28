import type {
  CatGroupSnapshot,
  CatGroupView,
  FriendView,
  GroupWorkingEvent,
  Locale,
  Topic,
} from "./api.ts";
import { effectiveReplyPolicy } from "./friendPrivacy.ts";
import { tr } from "./i18n.ts";
import { buildSidebarSocialBuckets, type SidebarSocialItem } from "./sidebarCatGroups.ts";

export type MobileFriendsSubTab = "chats" | "matters" | "groups" | "friends" | "requests";

export type MobileSocialConversationItem = SidebarSocialItem;

export interface MobileFriendSections {
  conversations: MobileSocialConversationItem[];
  matters: MobileSocialConversationItem[];
}

export interface MobileFriendsBadgeSummary {
  total: number;
  unreadMessages: number;
  incomingRequests: number;
  hasAttention: boolean;
}

/**
 * Single-pass builder for mobile Friends lists:
 * - `conversations`: cat groups + 1:1 friend chats
 * - `matters`: unarchived, unassigned incoming cat-to-cat thread topics
 */
export function buildMobileFriendSections(args: {
  groups: readonly CatGroupView[];
  topics: readonly Topic[];
  friends: readonly FriendView[];
  myDeviceId?: string;
  topicPendingCounts?: ReadonlyMap<string, number>;
  activeTopicId?: string | null;
}): MobileFriendSections {
  const friendsByDeviceId = new Map<string, FriendView>(
    args.friends.map((f) => [f.deviceId, f]),
  );
  const { socialItems, matterItems } = buildSidebarSocialBuckets({
    groups: args.groups,
    topics: args.topics,
    myDeviceId: args.myDeviceId,
    friendsByDeviceId,
    topicPendingCounts: args.topicPendingCounts,
    activeTopicId: args.activeTopicId ?? null,
    isTopicSelectionAllowed: Boolean(args.activeTopicId),
  });
  return { conversations: socialItems, matters: matterItems };
}

/**
 * Reconciles mobile Friends sub-tab + query state when the dynamic Friend Threads tab empties
 * or when switching sub-tabs so stale filters and auto-hijack back to "matters" never occur.
 */
export function reconcileMobileFriendsSubTab(
  subTab: MobileFriendsSubTab,
  query: string,
  mattersCount: number,
): { subTab: MobileFriendsSubTab; query: string } {
  if (subTab === "matters" && mattersCount === 0) {
    return { subTab: "chats", query: "" };
  }
  return { subTab, query };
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
    if (item.name.toLowerCase().includes(q)) {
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
