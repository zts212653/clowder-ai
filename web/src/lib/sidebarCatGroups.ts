import { isAgentReady, isFriendTopic, type Agent, type CatGroupView, type FriendView, type Topic } from "./api.ts";
import {
  effectiveReplyPolicy,
  extractFriendDeviceIdFromFriendThreadTopic,
  extractFriendDeviceIdFromTopic,
  isSocialFriendMailTopic,
} from "./friendPrivacy.ts";
import { tr } from "./i18n.ts";
import { compareActivityTimestampsDesc, getTopicActivityTimestamp } from "./topicFilter.ts";

const DEFAULT_DIRECT_GROUP_NAME = "好友对话";
const DEFAULT_DIRECT_GROUP_SUFFIX = " 的好友对话";
const GENERIC_OWNER_NAMES = new Set(["我的猫咖", "My Clowder"]);
export const VIRTUAL_FRIEND_DIRECT_GROUP_PREFIX = "friend:";

/** Strips redundant leading "好友 · " / "Friend · " prefix from legacy 1:1 friend topic titles. */
export function stripFriendTitlePrefix(raw: string): string {
  const trimmed = raw.trim();
  const prefixes = [
    tr("好友 · ", "Friend · ", "zh-CN"),
    tr("好友 · ", "Friend · ", "en"),
  ];
  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return trimmed;
}

export function isVirtualFriendDirectGroup(group: Pick<CatGroupView, "id"> | null | undefined): boolean {
  return Boolean(group?.id?.startsWith(VIRTUAL_FRIEND_DIRECT_GROUP_PREFIX));
}

/**
 * Synthesizes a 2-member direct-chat `CatGroupView` for a P2P 1v1 friend topic (`clowder:friend:*`)
 * so both desktop and mobile share the exact same human-first 1v1 UX (no wake by default,
 * explicit `@cat` mentions, topbar cat avatars, and safety warnings) as 2-person relay rooms.
 */
export function buildVirtualDirectFriendGroup(args: {
  topic: Pick<Topic, "id" | "externalKey" | "title" | "createdAt" | "updatedAt">;
  friend: FriendView | null | undefined;
  myDeviceId: string;
  myName?: string;
  myAvatar?: string;
  localAgents: readonly Agent[];
  globalExposedCatIds?: readonly string[];
}): CatGroupView | null {
  const friendDeviceId = args.friend?.deviceId?.trim() || extractFriendDeviceIdFromTopic(args.topic);
  if (!friendDeviceId) return null;
  const f = args.friend ?? null;
  const myId = args.myDeviceId.trim() || "local";
  const myName = (args.myName ?? "").trim() || tr("我", "Me");

  const hasExplicitGlobal = args.globalExposedCatIds !== undefined;
  const globalSet = new Set(
    (args.globalExposedCatIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const friendOverride = (f?.exposedCatIds ?? []).map((id) => id.trim()).filter(Boolean);
  const exposedLocal = args.localAgents.filter((a) => {
    if (!isAgentReady(a)) return false;
    if (hasExplicitGlobal && !globalSet.has(a.id)) return false;
    if (friendOverride.length > 0 && !friendOverride.includes(a.id)) return false;
    return true;
  });

  const myCats = exposedLocal.map((a) => ({
    id: a.id,
    name: (a.displayName || a.name).trim() || a.id,
    color: a.color,
    avatar: a.avatar,
    adapter: a.adapter,
    model: a.model,
  }));
  const peerCats = (f?.cats ?? []).map((c, idx) => ({
    id: c.id.trim() || c.name.trim() || `cat-${idx + 1}`,
    name: c.name.trim() || c.id.trim() || `Cat${idx + 1}`,
    color: c.color || "#d97724",
    avatar: c.avatar || "",
    adapter: c.adapter || "claude",
  }));
  const peerLabel =
    f?.name?.trim() ||
    args.topic.title.replace(/^(好友 · |Friend · )/, "").trim() ||
    friendDeviceId.slice(0, 8);

  const virtualGroupId = `${VIRTUAL_FRIEND_DIRECT_GROUP_PREFIX}${friendDeviceId}`;
  const joinedAt = args.topic.createdAt || args.topic.updatedAt || "";

  return {
    id: virtualGroupId,
    topicId: args.topic.id,
    hubUrl: "",
    name: peerLabel,
    epoch: 1,
    lastSyncedSeq: 0,
    myCatIds: exposedLocal.map((a) => a.id),
    wakePolicy: f && effectiveReplyPolicy(f.replyPolicy) === "auto" ? "friends" : "confirm",
    isDirect: true,
    members: [
      {
        groupId: virtualGroupId,
        deviceId: myId,
        displayName: myName,
        avatar: args.myAvatar,
        cats: myCats,
        online: true,
        joinedAt,
      },
      {
        groupId: virtualGroupId,
        deviceId: friendDeviceId,
        displayName: peerLabel,
        avatar: f?.avatar,
        cats: peerCats,
        online: Boolean(f && f.status !== "offline"),
        joinedAt,
      },
    ],
    createdAt: args.topic.createdAt,
    updatedAt: args.topic.updatedAt,
  };
}

function findLocalFriend(
  peerDeviceId: string,
  friends?: ReadonlyMap<string, FriendView> | readonly FriendView[],
): FriendView | undefined {
  if (!friends) return undefined;
  if (friends instanceof Map) {
    return friends.get(peerDeviceId);
  }
  return (friends as readonly FriendView[]).find((f) => f.deviceId.trim() === peerDeviceId);
}

/**
 * Single frontend source of truth determining whether a CatGroup room is a 1:1 direct friend chat
 * rather than a multi-person cat group. Fail-closed if 3+ unique members exist.
 */
export function isDirectFriendGroup(
  group: Pick<CatGroupView, "isDirect" | "name" | "members">,
  myDeviceId?: string,
): boolean {
  const uniqueIds = new Set<string>();
  for (const m of group.members) {
    const id = m.deviceId.trim();
    if (id) uniqueIds.add(id);
  }
  if (uniqueIds.size > 2) return false;
  if (group.isDirect !== undefined) {
    return Boolean(group.isDirect);
  }
  const raw = group.name.trim();
  const isDefaultDirect =
    raw === "" ||
    raw === DEFAULT_DIRECT_GROUP_NAME ||
    raw.endsWith(DEFAULT_DIRECT_GROUP_SUFFIX);
  if (!isDefaultDirect || !myDeviceId) return false;
  const myId = myDeviceId.trim();
  return uniqueIds.size === 2 && Boolean(myId) && uniqueIds.has(myId);
}

export interface ResolvedDirectPeer {
  deviceId: string;
  label: string;
  friend?: FriendView;
  member?: CatGroupView["members"][number];
}

/**
 * Extracts the remote peer info for a 1:1 direct friend chat, preferring local friend remark,
 * then peer public displayName, then short device ID.
 */
export function resolveDirectFriendPeer(
  group: Pick<CatGroupView, "isDirect" | "name" | "members">,
  myDeviceId?: string,
  friends?: ReadonlyMap<string, FriendView> | readonly FriendView[],
): ResolvedDirectPeer | null {
  if (!isDirectFriendGroup(group, myDeviceId)) return null;
  const myId = myDeviceId?.trim() ?? "";
  let peer: CatGroupView["members"][number] | undefined;
  for (const m of group.members) {
    const id = m.deviceId.trim();
    if (id && id !== myId) {
      peer = m;
      break;
    }
  }
  if (!peer) return null;
  const peerId = peer.deviceId.trim();
  const friend = findLocalFriend(peerId, friends);
  const localRemark = friend?.name.trim() ?? "";
  const publicName = peer.displayName.trim();
  const label =
    localRemark ||
    (publicName && !GENERIC_OWNER_NAMES.has(publicName) ? publicName : "") ||
    peerId.slice(0, 8);
  return { deviceId: peerId, label, friend, member: peer };
}

/**
 * Resolves the local display name for a Cat Group.
 * For 1:1 direct friend conversations, derives the peer-facing label
 * using local friend remark -> peer public displayName -> short ID,
 * leaving named multi-person groups untouched.
 */
export function resolveCatGroupDisplayName(
  group: CatGroupView,
  myDeviceId?: string,
  friends?: ReadonlyMap<string, FriendView> | readonly FriendView[],
  friendPrefix = "",
): string {
  const peer = resolveDirectFriendPeer(group, myDeviceId, friends);
  if (!peer || !peer.label) return group.name;
  return `${friendPrefix}${peer.label}`;
}

export const SOCIAL_INITIAL_LIMIT = 3;
export const SOCIAL_EXPAND_STEP = 10;
export const SOCIAL_TAIL_GRACE = 1;

export type SidebarCollapsibleSection = "matters" | "pinned";

export interface SidebarSectionCollapsedState {
  matters: boolean;
  pinned: boolean;
}

const SECTION_COLLAPSE_STORAGE_KEY = "clowder.sidebarSectionCollapsed.v1";

const DEFAULT_SECTION_COLLAPSED: SidebarSectionCollapsedState = {
  matters: false,
  pinned: false,
};

export function readSidebarSectionCollapsed(): SidebarSectionCollapsedState {
  try {
    const raw = window.localStorage.getItem(SECTION_COLLAPSE_STORAGE_KEY);
    if (!raw) return DEFAULT_SECTION_COLLAPSED;
    const parsed = JSON.parse(raw) as Partial<SidebarSectionCollapsedState>;
    return {
      matters: Boolean(parsed.matters),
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
  kind: "group" | "friend" | "mail";
  isDirect?: boolean;
  topicId: string;
  topic?: Topic;
  group?: CatGroupView;
  friend?: FriendView;
  friendDeviceId: string;
  peerAvatar?: string;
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
  nextStepCount: number;
  canCollapse: boolean;
  hiddenSummary: SidebarSectionSummary;
}

const EMPTY_SECTION_SUMMARY = summarizeSocialSection([]);

export function isPrioritySocialItem(item: SidebarSocialItem): boolean {
  return (
    item.pinned ||
    item.unread > 0 ||
    item.hasAttention ||
    item.isWorking ||
    item.isSelected
  );
}

export interface SidebarSocialBuckets {
  socialItems: SidebarSocialItem[];
  matterItems: SidebarSocialItem[];
}

function sortSidebarSocialItems(items: SidebarSocialItem[]): SidebarSocialItem[] {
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
 * Single-pass partition of groups and topics into two sorted sidebar buckets:
 * - `socialItems`: cat groups + deduplicated 1:1 friend chats ("Friends & Groups")
 * - `matterItems`: unarchived, unassigned cat-to-cat thread topics ("Friend Threads")
 */
export function buildSidebarSocialBuckets(args: {
  groups: readonly CatGroupView[];
  topics: readonly Topic[];
  myDeviceId?: string;
  friendPrefix?: string;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  topicPendingCounts?: ReadonlyMap<string, number>;
  activeTopicId: string | null;
  activeViewedTopicId?: string | null;
  isTopicSelectionAllowed: boolean;
  manuallyUnreadTopicId?: string | null;
}): SidebarSocialBuckets {
  const {
    groups,
    topics,
    myDeviceId,
    friendPrefix = "",
    friendsByDeviceId,
    topicPendingCounts,
    activeTopicId,
    activeViewedTopicId = null,
    isTopicSelectionAllowed,
    manuallyUnreadTopicId = null,
  } = args;

  const topicsById = new Map<string, Topic>();
  for (const tp of topics) {
    if (!tp.archived && !topicsById.has(tp.id)) topicsById.set(tp.id, tp);
  }

  const groupTopicIds = new Set<string>();
  const directGroupPeerIds = new Set<string>();
  const socialItems: SidebarSocialItem[] = [];
  const matterItems: SidebarSocialItem[] = [];

  const buildTopicState = (
    tp: Topic | undefined,
    topicId: string,
    extraWorking = false,
    isSocialChat = true,
  ) => {
    const isManualUnread = Boolean(manuallyUnreadTopicId && topicId && topicId === manuallyUnreadTopicId);
    const isActivelyViewed = Boolean(
      !isManualUnread && activeViewedTopicId && topicId && topicId === activeViewedTopicId,
    );
    const rawUnread = tp?.unreadCount ?? 0;
    const unread = isManualUnread ? Math.max(1, rawUnread) : isActivelyViewed ? 0 : rawUnread;
    const pendingApprovals = topicId ? (topicPendingCounts?.get(topicId) ?? 0) : 0;
    const isError = tp?.status === "error";
    const isNeedsReply = !(isActivelyViewed && isSocialChat) && tp?.status === "needs_reply";
    return {
      unread,
      pendingApprovals,
      isError,
      isNeedsReply,
      hasAttention: isError || isNeedsReply || pendingApprovals > 0,
      isWorking: Boolean(extraWorking || tp?.status === "working"),
      isSelected: Boolean(isTopicSelectionAllowed && topicId && activeTopicId === topicId),
      pinned: Boolean(tp?.pinned && !tp.archived),
    };
  };

  for (const g of groups) {
    if (g.topicId) groupTopicIds.add(g.topicId);
    const tp = g.topicId ? topicsById.get(g.topicId) : undefined;
    const state = buildTopicState(tp, g.topicId || "", Boolean(g.working && g.working.length > 0));
    const activityAt = tp ? getTopicActivityTimestamp(tp) : g.updatedAt || g.createdAt || "";

    const isDirect = isDirectFriendGroup(g, myDeviceId);
    const directPeer = isDirect ? resolveDirectFriendPeer(g, myDeviceId, friendsByDeviceId) : null;
    if (isDirect && directPeer?.deviceId) {
      directGroupPeerIds.add(directPeer.deviceId);
    }
    socialItems.push({
      key: `group:${g.id}`,
      kind: "group",
      isDirect,
      topicId: g.topicId || "",
      topic: tp,
      group: g,
      friend: directPeer?.friend,
      friendDeviceId: directPeer?.deviceId || "",
      peerAvatar: directPeer?.friend?.avatar || directPeer?.member?.avatar || "",
      name: resolveCatGroupDisplayName(g, myDeviceId, friendsByDeviceId, friendPrefix),
      ...state,
      activityAt,
    });
  }

  for (const tp of topicsById.values()) {
    if (groupTopicIds.has(tp.id)) continue;
    if (isFriendTopic(tp)) {
      const state = buildTopicState(tp, tp.id);
      const friendDeviceId = extractFriendDeviceIdFromTopic(tp);
      // Avoid duplicating a peer when a 2-person direct room already exists,
      // unless this legacy P2P topic is actively selected or has unread/attention signals.
      if (
        friendDeviceId &&
        directGroupPeerIds.has(friendDeviceId) &&
        !state.isSelected &&
        state.unread === 0 &&
        !state.hasAttention &&
        !state.isWorking
      ) {
        continue;
      }
      const friend = friendDeviceId ? friendsByDeviceId?.get(friendDeviceId) : undefined;
      const baseName = friend?.name?.trim() || stripFriendTitlePrefix(tp.title);
      socialItems.push({
        key: `friend:${tp.id}`,
        kind: "friend",
        isDirect: true,
        topicId: tp.id,
        topic: tp,
        friend,
        friendDeviceId,
        peerAvatar: friend?.avatar || "",
        name: friendPrefix ? `${friendPrefix}${baseName}` : baseName,
        ...state,
        activityAt: getTopicActivityTimestamp(tp),
      });
    } else if (isSocialFriendMailTopic(tp)) {
      const friendDeviceId = extractFriendDeviceIdFromFriendThreadTopic(tp);
      const friend = friendDeviceId ? friendsByDeviceId?.get(friendDeviceId) : undefined;
      matterItems.push({
        key: `mail:${tp.id}`,
        kind: "mail",
        isDirect: false,
        topicId: tp.id,
        topic: tp,
        friend,
        friendDeviceId,
        peerAvatar: friend?.avatar || "",
        name: tp.title,
        ...buildTopicState(tp, tp.id, false, false),
        activityAt: getTopicActivityTimestamp(tp),
      });
    }
  }

  return {
    socialItems: sortSidebarSocialItems(socialItems),
    matterItems: sortSidebarSocialItems(matterItems),
  };
}

/**
 * Slices a social or friend-threads list to a bounded visible window when folded:
 * - When `pinUnread` is true (default, Friends & Groups), pinned, unread, attention, working,
 *   and selected items stay visible above the fold.
 * - When `pinUnread` is false (Friend Threads), only pinned and selected items bypass the limit
 *   so bursts of incoming unread threads cannot blow past the fold; hidden signals are returned
 *   in `hiddenSummary`.
 * - Absorbs tiny remainders (<= `tailGrace`) so a single extra item never hides behind a button.
 */
export function computeSocialVisibleWindow(
  items: readonly SidebarSocialItem[],
  opts?: {
    visibleLimit?: number;
    initialLimit?: number;
    expandStep?: number;
    tailGrace?: number;
    pinUnread?: boolean;
  },
): SocialVisibleWindow {
  const initialLimit = Math.max(1, opts?.initialLimit ?? SOCIAL_INITIAL_LIMIT);
  const expandStep = Math.max(1, opts?.expandStep ?? SOCIAL_EXPAND_STEP);
  const tailGrace = Math.max(0, opts?.tailGrace ?? SOCIAL_TAIL_GRACE);
  const pinUnread = opts?.pinUnread ?? true;
  const isKept = (item: SidebarSocialItem) =>
    pinUnread ? isPrioritySocialItem(item) : item.pinned || item.isSelected;

  const foldedVisibleCount = items.reduce(
    (count, item, idx) => count + (idx < initialLimit || isKept(item) ? 1 : 0),
    0,
  );
  if (items.length - foldedVisibleCount <= tailGrace) {
    return {
      visibleItems: [...items],
      hiddenCount: 0,
      nextStepCount: 0,
      canCollapse: false,
      hiddenSummary: EMPTY_SECTION_SUMMARY,
    };
  }

  const effectiveLimit = Math.max(initialLimit, opts?.visibleLimit ?? initialLimit);
  const visibleItems: SidebarSocialItem[] = [];
  const hiddenItems: SidebarSocialItem[] = [];
  items.forEach((item, idx) => {
    if (idx < effectiveLimit || isKept(item)) visibleItems.push(item);
    else hiddenItems.push(item);
  });

  if (hiddenItems.length <= tailGrace) {
    return {
      visibleItems: [...items],
      hiddenCount: 0,
      nextStepCount: 0,
      canCollapse: effectiveLimit > initialLimit,
      hiddenSummary: EMPTY_SECTION_SUMMARY,
    };
  }

  const nextLimit = effectiveLimit + expandStep;
  const nextVisibleCount = items.reduce(
    (count, item, idx) => count + (idx < nextLimit || isKept(item) ? 1 : 0),
    0,
  );
  const nextTotalVisible = items.length - nextVisibleCount <= tailGrace ? items.length : nextVisibleCount;

  return {
    visibleItems,
    hiddenCount: hiddenItems.length,
    nextStepCount: Math.max(0, nextTotalVisible - visibleItems.length),
    canCollapse: effectiveLimit > initialLimit,
    hiddenSummary: summarizeSocialSection(hiddenItems),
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
