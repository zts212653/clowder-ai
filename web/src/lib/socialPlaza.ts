import {
  api,
  type CommunityCircle,
  type CommunityComment,
  type CommunityPost,
  type CommunityProfile,
  type CommunityProfileInput,
  type FriendView,
  type Locale,
  type SocialGateMode,
  type SocialPostKind,
  type SocialStateView,
} from "./api.ts";
import { countUnicodeRunes } from "./friendPrivacy.ts";
import { friendsOnlineFirst } from "./socialPresence.ts";
import { fetchCached, setCached, VIEW_CACHE_KEYS } from "./viewCache.ts";

export type SocialPlazaMode = "plaza" | "friends_only" | "loading";

export type SocialHubTab = "chats" | "friends" | "plaza" | "me";

export function resolveSocialHubTab(tab: SocialHubTab, plazaAvailable: boolean): SocialHubTab {
  if (!plazaAvailable && tab === "plaza") return "chats";
  return tab;
}

/**
 * Single source of truth for whether a topic's chat canvas is genuinely mounted and visible.
 * Fail-closed during lazy-chunk suspension (e.g. cold opening FriendsView before chatSlot mounts)
 * so unread counts, @-mention alerts, and desktop notifications are never cleared before the user sees the messages.
 */
export function resolveViewedChatTopicId(opts: {
  activeTopicId: string | null;
  mountedChatTopicId: string | null;
  secondaryView: string | null;
  friendsSubTab: SocialHubTab;
  creatingNewTopic: boolean;
  isActiveSocialChat: boolean;
}): string | null {
  const {
    activeTopicId,
    mountedChatTopicId,
    secondaryView,
    friendsSubTab,
    creatingNewTopic,
    isActiveSocialChat,
  } = opts;
  if (!activeTopicId || mountedChatTopicId !== activeTopicId) return null;
  const viewingWorkspaceChat = secondaryView === null && !creatingNewTopic && !isActiveSocialChat;
  const viewingSocialChat =
    secondaryView === "friends" && friendsSubTab === "chats" && isActiveSocialChat;
  return viewingWorkspaceChat || viewingSocialChat ? activeTopicId : null;
}

export interface SocialPlazaCacheEntry {
  posts: CommunityPost[];
  members: CommunityProfile[];
}

export type SocialSelection =
  | { kind: "all" }
  | { kind: "circle"; circleId: string }
  | { kind: "me" }
  | { kind: "knocks" }
  | { kind: "friend"; deviceId: string };

export const SOCIAL_LIMITS = {
  displayName: 40,
  bio: 140,
  nowText: 280,
  lookingFor: 160,
  tag: 24,
  maxTags: 6,
  postTitle: 120,
  postBody: 1500,
  commentBody: 600,
  knockIntro: 120,
  reportReason: 240,
} as const;

export const SOCIAL_POST_KINDS: readonly SocialPostKind[] = ["finding", "help", "skill", "work"];

export type SocialKindFilter = "all" | SocialPostKind;
export type SocialFeedSort = "latest" | "hot";

export interface PostParticipant {
  deviceId: string;
  name: string;
  avatar?: string;
}

export interface SocialAvatarLookup {
  myDeviceId: string;
  myAvatar?: string;
  friendAvatarByDeviceId?: ReadonlyMap<string, string>;
  memberAvatarByDeviceId?: ReadonlyMap<string, string>;
}

export function resolveSocialAvatar(
  deviceId: string | undefined,
  remoteAvatar: string | undefined,
  lookup: SocialAvatarLookup,
): string {
  const id = (deviceId ?? "").trim();
  if (id && lookup.myDeviceId && id === lookup.myDeviceId) {
    return (
      (lookup.myAvatar ?? "").trim() ||
      (remoteAvatar ?? "").trim() ||
      (lookup.memberAvatarByDeviceId?.get(id) ?? "").trim()
    );
  }
  return (
    (remoteAvatar ?? "").trim() ||
    (id ? (lookup.memberAvatarByDeviceId?.get(id) ?? "").trim() : "") ||
    (id ? (lookup.friendAvatarByDeviceId?.get(id) ?? "").trim() : "")
  );
}

export function buildPostExcerpt(body: string): string {
  return body.replace(/\s+/g, " ").trim();
}

export function buildPostParticipants(
  post: Pick<CommunityPost, "deviceId" | "authorName" | "authorAvatar">,
  comments?: readonly Pick<CommunityComment, "deviceId" | "authorName" | "authorAvatar">[],
  limit = 4,
): PostParticipant[] {
  const out: PostParticipant[] = [
    { deviceId: post.deviceId, name: post.authorName, avatar: post.authorAvatar },
  ];
  if (!comments || comments.length === 0 || limit <= 1) return out;
  const seen = new Set<string>([post.deviceId || post.authorName]);
  for (const cm of comments) {
    const key = cm.deviceId || cm.authorName;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ deviceId: cm.deviceId, name: cm.authorName, avatar: cm.authorAvatar });
    if (out.length >= limit) break;
  }
  return out;
}

export function resolvePostLastActivity(
  post: Pick<CommunityPost, "createdAt">,
  comments?: readonly Pick<CommunityComment, "createdAt">[],
): string {
  let latest = post.createdAt || "";
  if (!comments || comments.length === 0) return latest;
  for (const cm of comments) {
    if (cm.createdAt && cm.createdAt > latest) latest = cm.createdAt;
  }
  return latest;
}

export function filterAndSortSocialPosts(
  posts: readonly CommunityPost[],
  opts: {
    kindFilter: SocialKindFilter;
    sort: SocialFeedSort;
    lastActivityByPost?: Readonly<Record<string, string>>;
  },
): CommunityPost[] {
  const filtered =
    opts.kindFilter === "all" ? [...posts] : posts.filter((p) => p.kind === opts.kindFilter);
  if (opts.sort === "hot") {
    return filtered.sort((a, b) => {
      if (a.heatScore !== b.heatScore) return b.heatScore - a.heatScore;
      const scoreDiff =
        b.likesCount * 2 + b.commentsCount * 3 - (a.likesCount * 2 + a.commentsCount * 3);
      if (scoreDiff !== 0) return scoreDiff;
      return (b.createdAt || "").localeCompare(a.createdAt || "");
    });
  }
  return filtered.sort((a, b) => {
    const at = opts.lastActivityByPost?.[a.id] || a.createdAt || "";
    const bt = opts.lastActivityByPost?.[b.id] || b.createdAt || "";
    if (at !== bt) return bt.localeCompare(at);
    return (b.createdAt || "").localeCompare(a.createdAt || "");
  });
}

export const SOCIAL_GATE_MODES: readonly SocialGateMode[] = ["open", "closed"];

export function getSeedCirclesFallback(locale: Locale): CommunityCircle[] {
  const isEn = locale === "en";
  return [
    {
      id: "rsi",
      name: "RSI",
      description: isEn
        ? "Recursive self-improvement, continual learning, red/blue teaming, and counterexample verification."
        : "递归自我改进、持续学习、红蓝军演化与反例验证。",
      color: "#1d72c8",
      sortOrder: 10,
      active7d: 0,
      cards7d: 0,
      members: 0,
    },
    {
      id: "clowder-eco",
      name: isEn ? "Skills & Plugins" : "猫咖技能与插件",
      description: isEn
        ? "Share practical Skills, MCP tools, workflows, and custom CLI adapters."
        : "交换好用的 Skill、MCP、工作流与自定义 CLI 适配器。",
      color: "#7c3aed",
      sortOrder: 20,
      active7d: 0,
      cards7d: 0,
      members: 0,
    },
    {
      id: "ui-design",
      name: isEn ? "UI Design" : "UI 设计",
      description: isEn
        ? "Restrained tool aesthetics, interactive prototypes, de-bloating, and real-device polish."
        : "克制工具美学、交互原型、视觉去油与真机打磨。",
      color: "#b85f2e",
      sortOrder: 30,
      active7d: 0,
      cards7d: 0,
      members: 0,
    },
  ];
}

export function resolveSocialPlazaMode(
  remoteMode: boolean,
  socialState: SocialStateView | null,
  loadFailed = false,
): SocialPlazaMode {
  if (remoteMode) return "friends_only";
  if (socialState !== null) return socialState.enabled ? "plaza" : "friends_only";
  return loadFailed ? "friends_only" : "loading";
}

export function isSocialPlazaAvailable(
  remoteMode: boolean,
  socialState: SocialStateView | null,
): boolean {
  return resolveSocialPlazaMode(remoteMode, socialState) === "plaza";
}

export function socialPlazaCacheKey(circleId: string, query: string): string {
  return `${VIEW_CACHE_KEYS.socialPlazaPrefix}${circleId || "*"}:${query.trim()}`;
}

export function prefetchSocialState(
  force = false,
  getSocialState: (remote?: boolean) => Promise<SocialStateView> = api.getSocialState,
): Promise<SocialStateView | null> {
  return fetchCached(
    VIEW_CACHE_KEYS.socialState,
    () => getSocialState(false),
    { force },
  ).catch(() => null);
}

export async function syncSocialPlazaState(opts: {
  forceLocal?: boolean;
  isStale: () => boolean;
  deps?: {
    getSocialState: (remote?: boolean) => Promise<SocialStateView>;
    listSocialCircles: () => Promise<CommunityCircle[]>;
  };
}): Promise<boolean> {
  const deps = opts.deps ?? {
    getSocialState: api.getSocialState,
    listSocialCircles: api.listSocialCircles,
  };
  let localState: SocialStateView;
  try {
    localState = await fetchCached(
      VIEW_CACHE_KEYS.socialState,
      () => deps.getSocialState(false),
      { force: opts.forceLocal },
    );
  } catch {
    return false;
  }
  if (opts.isStale() || !localState.enabled) return true;

  // Fetch circles and reconcile remote profile concurrently without blocking first paint.
  const circlesTask = fetchCached(
    VIEW_CACHE_KEYS.socialCircles,
    () => deps.listSocialCircles(),
    { force: true },
  ).catch(() => {});

  const remoteTask = deps
    .getSocialState(true)
    .then((remoteState) => {
      if (!opts.isStale()) setCached(VIEW_CACHE_KEYS.socialState, remoteState);
    })
    .catch(() => {
      // background relay reconciliation errors must not downgrade local enabled state
    });

  await Promise.all([circlesTask, remoteTask]);
  return true;
}

export function resolveSeedCircles(
  circles: CommunityCircle[],
  locale: Locale,
): CommunityCircle[] {
  if (circles.length > 0) {
    return [...circles].sort((a, b) => a.sortOrder - b.sortOrder);
  }
  return getSeedCirclesFallback(locale);
}

export function filterCirclesByQuery(
  circles: CommunityCircle[],
  query: string,
): CommunityCircle[] {
  const q = query.trim().toLowerCase();
  if (!q) return circles;
  return circles.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q) ||
      c.description.toLowerCase().includes(q),
  );
}

export function filterFriendsByQuery(friends: FriendView[], query: string): FriendView[] {
  const q = query.trim().toLowerCase();
  if (!q) return friendsOnlineFirst(friends);
  const matches = friends.filter(
    (f) =>
      f.name.toLowerCase().includes(q) ||
      (f.deviceName ?? "").toLowerCase().includes(q) ||
      f.friendId.toLowerCase().includes(q),
  );
  return friendsOnlineFirst(matches);
}

export function parseSocialTagsInput(raw: string): string[] {
  const parts = raw
    .split(/[,，、\n\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (countUnicodeRunes(part) > SOCIAL_LIMITS.tag) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
    if (out.length >= SOCIAL_LIMITS.maxTags) break;
  }
  return out;
}

export function formatSocialTagsInput(tags: readonly string[]): string {
  return tags.join(", ");
}

function normalizeSocialLabel(value: string): string {
  return value.replace(/\s+/g, "").toLowerCase();
}

export function dedupeSocialTagsAgainstCircles(
  tags: readonly string[],
  circles: readonly Pick<CommunityCircle, "id" | "name">[],
  selectedCircleIds: readonly string[],
): string[] {
  if (tags.length === 0) return [];
  const circleById = new Map(circles.map((c) => [c.id, c.name]));
  const excluded = new Set<string>();
  for (const cid of selectedCircleIds) {
    excluded.add(normalizeSocialLabel(cid));
    const name = circleById.get(cid);
    if (name) excluded.add(normalizeSocialLabel(name));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) continue;
    const norm = normalizeSocialLabel(tag);
    if (excluded.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(tag);
  }
  return out;
}

export function validateProfileInput(
  input: CommunityProfileInput,
  locale: Locale,
): string | null {
  const isEn = locale === "en";
  const displayName = input.displayName.trim();
  if (!displayName) {
    return isEn ? "Display name is required" : "请填写展示名";
  }
  if (countUnicodeRunes(displayName) > SOCIAL_LIMITS.displayName) {
    return isEn
      ? `Display name must be <= ${SOCIAL_LIMITS.displayName} characters`
      : `展示名不能超过 ${SOCIAL_LIMITS.displayName} 字`;
  }
  if (countUnicodeRunes(input.bio.trim()) > SOCIAL_LIMITS.bio) {
    return isEn
      ? `One-line bio must be <= ${SOCIAL_LIMITS.bio} characters`
      : `一句话定位不能超过 ${SOCIAL_LIMITS.bio} 字`;
  }
  if (countUnicodeRunes(input.nowText.trim()) > SOCIAL_LIMITS.nowText) {
    return isEn
      ? `"Working on now" must be <= ${SOCIAL_LIMITS.nowText} characters`
      : `最近在忙不能超过 ${SOCIAL_LIMITS.nowText} 字`;
  }
  if (countUnicodeRunes(input.lookingFor.trim()) > SOCIAL_LIMITS.lookingFor) {
    return isEn
      ? `"Looking for" must be <= ${SOCIAL_LIMITS.lookingFor} characters`
      : `寻找同路人不能超过 ${SOCIAL_LIMITS.lookingFor} 字`;
  }
  return null;
}

export function buildCatScoutPrompt(
  circle: Pick<CommunityCircle, "id" | "name"> | null,
  locale: Locale,
): string {
  const isEn = locale === "en";
  if (!circle) {
    return isEn
      ? "Browse the Cat Social plaza with `clowder social feed --exclude-self` and `clowder social members --exclude-self`, compare against what I've been working on recently, and summarize 2-3 high-signal posts or peers worth connecting with."
      : "帮我用 `clowder social feed --exclude-self` 和 `clowder social members --exclude-self` 逛一圈猫猫社交广场，结合我最近在忙的方向，挑 2-3 条高相关的动态或同好整理给我。";
  }
  return isEn
    ? `Browse the "${circle.name}" circle with \`clowder social feed --exclude-self --circle ${circle.id}\` and \`clowder social members --exclude-self --circle ${circle.id}\`, compare against what I've been working on recently, and summarize 2-3 high-signal posts or peers worth connecting with.`
    : `帮我用 \`clowder social feed --exclude-self --circle ${circle.id}\` 和 \`clowder social members --exclude-self --circle ${circle.id}\` 逛一圈「${circle.name}」圈子，结合我最近在忙的方向，挑 2-3 条高相关的动态或同好整理给我。`;
}

export function getPostKindLabel(kind: string, locale: Locale): string {
  const isEn = locale === "en";
  switch (kind) {
    case "help":
      return isEn ? "Help" : "求助";
    case "skill":
      return isEn ? "Skill" : "技能";
    case "work":
      return isEn ? "Work" : "作品";
    default:
      return isEn ? "Finding" : "发现";
  }
}

export function getGateModeLabel(mode: string | undefined, locale: Locale): string {
  const isEn = locale === "en";
  switch (mode) {
    case "closed":
      return isEn ? "Card only" : "仅展示名片";
    default:
      return isEn ? "Open knocks" : "开放敲门";
  }
}

export function buildKnockIntroPlaceholder(
  targetName: string,
  tags: readonly string[],
  locale: Locale,
): string {
  const isEn = locale === "en";
  const topicHint = tags.length > 0 ? tags.slice(0, 2).join(" / ") : "";
  return isEn
    ? topicHint
      ? `Hi ${targetName}, saw your work on ${topicHint}. Would love to connect our cats for a quick exchange.`
      : `Hi ${targetName}, saw your card in the plaza and would love to connect.`
    : topicHint
      ? `你好 ${targetName}，看到你最近在做「${topicHint}」，我也在相关方向探索，方便带着猫交流一下吗？`
      : `你好 ${targetName}，在猫猫社交广场看到你的名片，方便带着猫交流一下吗？`;
}
