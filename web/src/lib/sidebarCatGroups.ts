import type { CatGroupView, FriendView, Topic } from "./api.ts";
import { extractFriendDeviceIdFromTopic } from "./friendDirect.ts";
import { tr } from "./i18n.ts";
import { compareActivityTimestampsDesc, getTopicActivityTimestamp } from "./topicFilter.ts";

const DEFAULT_DIRECT_GROUP_NAME = "好友对话";
const DEFAULT_DIRECT_GROUP_SUFFIX = " 的好友对话";
const GENERIC_OWNER_NAMES = new Set(["我的猫咖", "My Clowder"]);

function findLocalFriendName(
  peerDeviceId: string,
  friends?: ReadonlyMap<string, FriendView> | readonly FriendView[],
): string {
  if (!friends) return "";
  if (friends instanceof Map) {
    return friends.get(peerDeviceId)?.name.trim() ?? "";
  }
  return (friends as readonly FriendView[]).find((f) => f.deviceId.trim() === peerDeviceId)?.name.trim() ?? "";
}

/**
 * Resolves the local display name for a Cat Group.
 * For 2-person direct friend groups still using the backend default name ("好友对话" or "<creator> 的好友对话"),
 * derives the peer-facing label ("好友 · <peer>") using local friend remark -> peer public displayName -> short ID,
 * leaving custom/renamed groups and multi-person groups untouched.
 */
export function resolveCatGroupDisplayName(
  group: CatGroupView,
  myDeviceId?: string,
  friends?: ReadonlyMap<string, FriendView> | readonly FriendView[],
  friendPrefix = tr("好友 · ", "Friend · "),
): string {
  const raw = group.name.trim();
  const isDefaultDirect =
    raw === "" ||
    raw === DEFAULT_DIRECT_GROUP_NAME ||
    raw.endsWith(DEFAULT_DIRECT_GROUP_SUFFIX);
  if (!isDefaultDirect || !myDeviceId) return group.name;

  const myId = myDeviceId.trim();
  const uniqueMembers = new Map<string, CatGroupView["members"][number]>();
  for (const m of group.members) {
    const id = m.deviceId.trim();
    if (id) uniqueMembers.set(id, m);
  }
  if (uniqueMembers.size !== 2 || !uniqueMembers.has(myId)) {
    return group.name;
  }
  let peer: CatGroupView["members"][number] | undefined;
  for (const [id, m] of uniqueMembers) {
    if (id !== myId) {
      peer = m;
      break;
    }
  }
  if (!peer) return group.name;

  const peerId = peer.deviceId.trim();
  const localRemark = findLocalFriendName(peerId, friends);
  const publicName = peer.displayName.trim();
  const peerLabel =
    localRemark ||
    (publicName && !GENERIC_OWNER_NAMES.has(publicName) ? publicName : "") ||
    peerId.slice(0, 8);
  return peerLabel ? `${friendPrefix}${peerLabel}` : group.name;
}

export const SOCIAL_INITIAL_LIMIT = 3;
export const SOCIAL_TAIL_GRACE = 1;

export type SidebarCollapsibleSection = "groups" | "pinned";

export interface SidebarSectionCollapsedState {
  groups: boolean;
  pinned: boolean;
}

const SECTION_COLLAPSE_STORAGE_KEY = "clowder.sidebarSectionCollapsed.v1";

const DEFAULT_SECTION_COLLAPSED: SidebarSectionCollapsedState = {
  groups: false,
  pinned: false,
};

export function readSidebarSectionCollapsed(): SidebarSectionCollapsedState {
  try {
    const raw = window.localStorage.getItem(SECTION_COLLAPSE_STORAGE_KEY);
    if (!raw) return DEFAULT_SECTION_COLLAPSED;
    const parsed = JSON.parse(raw) as Partial<SidebarSectionCollapsedState>;
    return {
      groups: Boolean(parsed.groups),
      pinned: Boolean(parsed.pinned),
    };
  } catch {
    return DEFAULT_SECTION_COLLAPSED;
  }
}

export function writeSidebarSectionCollapsed(state: SidebarSectionCollapsedState): void {
  try {
    window.localStorage.setItem(SECTION_COLLAPSE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

export interface SidebarSocialItem {
  key: string;
  kind: "group" | "friend";
  topicId: string;
  topic?: Topic;
  group?: CatGroupView;
  friend?: FriendView;
  name: string;
  pinned: boolean;
  unread: number;
  pendingApprovals: number;
  isError: boolean;
  isNeedsReply: boolean;
  hasAttention: boolean;
  isWorking: boolean;
  isSelected: boolean;
  activityAt: string;
}

export interface SidebarSectionSummary {
  totalUnread: number;
  pendingApprovals: number;
  hasError: boolean;
  hasNeedsReply: boolean;
  hasAttention: boolean;
  hasWorking: boolean;
  hasActive: boolean;
}

export interface SocialVisibleWindow {
  visibleItems: SidebarSocialItem[];
  hiddenCount: number;
  canCollapse: boolean;
}

export function isPrioritySocialItem(item: SidebarSocialItem): boolean {
  return (
    item.pinned ||
    item.unread > 0 ||
    item.hasAttention ||
    item.isWorking ||
    item.isSelected
  );
}

/**
 * Merges cat groups and non-duplicate legacy 1:1 friend topics into a single
 * unified list sorted by pinned first, then most recent activity descending.
 */
export function buildSidebarSocialItems(args: {
  groups: readonly CatGroupView[];
  friendTopics: readonly Topic[];
  myDeviceId?: string;
  friendPrefix?: string;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  topicsById: ReadonlyMap<string, Topic>;
  topicPendingCounts?: ReadonlyMap<string, number>;
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
}): SidebarSocialItem[] {
  const {
    groups,
    friendTopics,
    myDeviceId,
    friendPrefix,
    friendsByDeviceId,
    topicsById,
    topicPendingCounts,
    activeTopicId,
    isTopicSelectionAllowed,
  } = args;

  const groupTopicIds = new Set<string>();
  const items: SidebarSocialItem[] = [];

  for (const g of groups) {
    if (g.topicId) groupTopicIds.add(g.topicId);
    const tp = g.topicId ? topicsById.get(g.topicId) : undefined;
    const unread = tp?.unreadCount ?? 0;
    const pendingApprovals = g.topicId ? (topicPendingCounts?.get(g.topicId) ?? 0) : 0;
    const isError = tp?.status === "error";
    const isNeedsReply = tp?.status === "needs_reply";
    const hasAttention = isError || isNeedsReply || pendingApprovals > 0;
    const isWorking = Boolean((g.working && g.working.length > 0) || tp?.status === "working");
    const isSelected = Boolean(isTopicSelectionAllowed && g.topicId && activeTopicId === g.topicId);
    const pinned = Boolean(tp?.pinned && !tp.archived);
    const activityAt = tp ? getTopicActivityTimestamp(tp) : g.updatedAt || g.createdAt || "";

    items.push({
      key: `group:${g.id}`,
      kind: "group",
      topicId: g.topicId || "",
      topic: tp,
      group: g,
      name: resolveCatGroupDisplayName(g, myDeviceId, friendsByDeviceId, friendPrefix),
      pinned,
      unread,
      pendingApprovals,
      isError,
      isNeedsReply,
      hasAttention,
      isWorking,
      isSelected,
      activityAt,
    });
  }

  for (const tp of friendTopics) {
    if (groupTopicIds.has(tp.id)) continue;
    const unread = tp.unreadCount ?? 0;
    const pendingApprovals = topicPendingCounts?.get(tp.id) ?? 0;
    const isError = tp.status === "error";
    const isNeedsReply = tp.status === "needs_reply";
    const hasAttention = isError || isNeedsReply || pendingApprovals > 0;
    const isWorking = tp.status === "working";
    const isSelected = Boolean(isTopicSelectionAllowed && activeTopicId === tp.id);
    const pinned = Boolean(tp.pinned && !tp.archived);
    const friendDeviceId = extractFriendDeviceIdFromTopic(tp);
    const friend = friendDeviceId ? friendsByDeviceId?.get(friendDeviceId) : undefined;
    const activityAt = getTopicActivityTimestamp(tp);

    items.push({
      key: `friend:${tp.id}`,
      kind: "friend",
      topicId: tp.id,
      topic: tp,
      friend,
      name: tp.title,
      pinned,
      unread,
      pendingApprovals,
      isError,
      isNeedsReply,
      hasAttention,
      isWorking,
      isSelected,
      activityAt,
    });
  }

  items.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const timeCmp = compareActivityTimestampsDesc(a.activityAt, b.activityAt);
    if (timeCmp !== 0) return timeCmp;
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.key.localeCompare(b.key);
  });

  return items;
}

/**
 * Slices the unified Friends & Groups list to a bounded visible window when folded:
 * - Always keeps pinned, unread, attention, working, and selected items visible.
 * - Also includes the top `initialLimit` items in sorted order.
 * - Absorbs tiny remainders (<= `tailGrace`) so a single extra item never hides behind a button.
 */
export function computeSocialVisibleWindow(
  items: readonly SidebarSocialItem[],
  opts?: {
    expanded?: boolean;
    initialLimit?: number;
    tailGrace?: number;
  },
): SocialVisibleWindow {
  const initialLimit = Math.max(1, opts?.initialLimit ?? SOCIAL_INITIAL_LIMIT);
  const tailGrace = Math.max(0, opts?.tailGrace ?? SOCIAL_TAIL_GRACE);

  const foldedVisible = items.filter(
    (item, idx) => idx < initialLimit || isPrioritySocialItem(item),
  );
  const foldedHiddenCount = items.length - foldedVisible.length;
  const canFold = foldedHiddenCount > tailGrace;

  if (!canFold) {
    return {
      visibleItems: [...items],
      hiddenCount: 0,
      canCollapse: false,
    };
  }

  if (opts?.expanded) {
    return {
      visibleItems: [...items],
      hiddenCount: 0,
      canCollapse: true,
    };
  }

  return {
    visibleItems: foldedVisible,
    hiddenCount: foldedHiddenCount,
    canCollapse: false,
  };
}

export function summarizeSocialSection(
  items: readonly SidebarSocialItem[],
): SidebarSectionSummary {
  let totalUnread = 0;
  let pendingApprovals = 0;
  let hasError = false;
  let hasNeedsReply = false;
  let hasWorking = false;
  let hasActive = false;

  for (const item of items) {
    totalUnread += item.unread;
    pendingApprovals += item.pendingApprovals;
    if (item.isError) hasError = true;
    if (item.isNeedsReply) hasNeedsReply = true;
    if (item.isWorking) hasWorking = true;
    if (item.isSelected) hasActive = true;
  }

  return {
    totalUnread,
    pendingApprovals,
    hasError,
    hasNeedsReply,
    hasAttention: hasError || hasNeedsReply || pendingApprovals > 0,
    hasWorking,
    hasActive,
  };
}

export function summarizePinnedSection(args: {
  pinnedItems: readonly Topic[];
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  topicPendingCounts?: ReadonlyMap<string, number>;
}): SidebarSectionSummary {
  const { pinnedItems, activeTopicId, isTopicSelectionAllowed, topicPendingCounts } = args;
  let totalUnread = 0;
  let pendingApprovals = 0;
  let hasError = false;
  let hasNeedsReply = false;
  let hasWorking = false;
  let hasActive = false;

  for (const tp of pinnedItems) {
    const isSelected = Boolean(isTopicSelectionAllowed && activeTopicId === tp.id);
    if (isSelected) hasActive = true;
    if (!isSelected) totalUnread += tp.unreadCount ?? 0;
    pendingApprovals += topicPendingCounts?.get(tp.id) ?? 0;
    if (tp.status === "error") hasError = true;
    if (tp.status === "needs_reply") hasNeedsReply = true;
    if (tp.status === "working") hasWorking = true;
  }

  return {
    totalUnread,
    pendingApprovals,
    hasError,
    hasNeedsReply,
    hasAttention: hasError || hasNeedsReply || pendingApprovals > 0,
    hasWorking,
    hasActive,
  };
}
