import type { CatGroupView } from "./api/groups.ts";
import type { Message, Topic } from "./api/topicsTypes.ts";
import { isFriendTopic } from "./api/topicsTypes.ts";
import {
  extractFriendDeviceIdFromFriendThreadTopic,
  extractFriendDeviceIdFromTopic,
  isSocialChatTopic,
} from "./friendPrivacy.ts";
import { SOCIAL_RAIL_WIDTH_SPEC, clampPaneWidth, type PaneWidthSpec } from "./paneWidth.ts";
import { resolveDirectFriendPeer } from "./sidebarCatGroups.ts";
import { compareActivityTimestampsDesc, getTopicActivityTimestamp } from "./topicFilter.ts";

export type SocialThreadViewMode = "list" | "detail";

export const SOCIAL_THREAD_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-social-thread-width",
  defaultWidth: 404,
  minWidth: 320,
  maxWidth: 960,
};

/**
 * Below this viewport width, opening the right private thread pane in Social Hub
 * automatically collapses the left 288px conversation list so both chats keep
 * comfortable reading width.
 */
export const SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX = 1120;

const SOCIAL_CHROME_PX = 80;
const SOCIAL_CHAT_MIN_PX = 320;
const SOCIAL_DUAL_PANE_CENTER_MIN_PX = 260;

export function getSocialRailMaxWidth(viewportWidth: number, threadOpen: boolean): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return SOCIAL_RAIL_WIDTH_SPEC.maxWidth;
  }
  const reserved = SOCIAL_CHROME_PX + SOCIAL_CHAT_MIN_PX + (threadOpen ? SOCIAL_THREAD_WIDTH_SPEC.minWidth : 0);
  return clampPaneWidth(
    Math.max(SOCIAL_RAIL_WIDTH_SPEC.minWidth, Math.floor(viewportWidth - reserved)),
    SOCIAL_RAIL_WIDTH_SPEC,
  );
}

export function shouldOverlaySocialThreadPane(
  viewportWidth: number,
  railVisible: boolean,
  railWidth = SOCIAL_RAIL_WIDTH_SPEC.defaultWidth,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return false;
  if (viewportWidth <= 760) return true;
  if (!railVisible) return false;
  return (
    viewportWidth - SOCIAL_CHROME_PX - Math.max(0, Math.round(railWidth)) - SOCIAL_THREAD_WIDTH_SPEC.minWidth <
    SOCIAL_DUAL_PANE_CENTER_MIN_PX
  );
}

export function getSocialThreadMaxWidth(
  viewportWidth: number,
  railVisible: boolean,
  railWidth = SOCIAL_RAIL_WIDTH_SPEC.defaultWidth,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return SOCIAL_THREAD_WIDTH_SPEC.maxWidth;
  }
  const effectiveRail = Math.max(0, Math.round(railWidth));
  const reservedChrome = railVisible ? SOCIAL_CHROME_PX + effectiveRail + SOCIAL_CHAT_MIN_PX : 44 + 300 + 36;
  return clampPaneWidth(
    Math.max(SOCIAL_THREAD_WIDTH_SPEC.minWidth, Math.floor(viewportWidth - reservedChrome)),
    SOCIAL_THREAD_WIDTH_SPEC,
  );
}

export function shouldCollapseSocialRailForThread(
  viewportWidth: number,
  threadOpen: boolean,
  railForceExpanded = false,
): boolean {
  if (!threadOpen || railForceExpanded) return false;
  return viewportWidth > 0 && viewportWidth <= SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX;
}

/**
 * Resolves the peer friend device ID for a 1:1 direct chat (P2P `clowder:friend:*` or
 * 2-person direct Cat Group). Returns "" for multi-person groups or non-social topics.
 */
export function resolveDirectSocialPeerDeviceId(
  topic: Pick<Topic, "externalKey"> | null | undefined,
  group: Pick<CatGroupView, "isDirect" | "name" | "members"> | null | undefined,
  myDeviceId?: string,
): string {
  const directPeerId = group ? resolveDirectFriendPeer(group, myDeviceId)?.deviceId : "";
  if (directPeerId) return directPeerId;
  if (topic && isFriendTopic(topic)) {
    return extractFriendDeviceIdFromTopic(topic);
  }
  return "";
}

/**
 * Updates mobile `topicPath` when jumping to `targetId`. When `fromTopicId` matches the top of the
 * stack, preserves a loop-free return stack (popping if `targetId` is already the previous entry);
 * otherwise resets to a single-entry root stack `[targetId]`.
 */
export function pushMobileTopicPath(
  prev: readonly string[],
  targetId: string,
  fromTopicId?: string,
): string[] {
  if (fromTopicId && prev.at(-1) === fromTopicId) {
    return prev.at(-2) === targetId ? prev.slice(0, -1) : [...prev.filter((id) => id !== targetId), targetId];
  }
  return [targetId];
}

/**
 * Reports whether mobile Back from `activeTopic` should pop to `parentTopic` instead of exiting
 * to the conversation list: true for normal parent-child subtopics and bidirectional 1:1 ↔ friend-thread jumps.
 */
export function canMobileBackToTopic(
  activeTopic: Pick<Topic, "id" | "sourceTopicId" | "externalKey"> | null | undefined,
  parentTopic: Pick<Topic, "id" | "archived" | "externalKey"> | null | undefined,
  groups: readonly Pick<CatGroupView, "id" | "topicId" | "isDirect" | "name" | "members">[] | undefined,
  myDeviceId?: string,
): boolean {
  if (!activeTopic || !parentTopic || parentTopic.archived) return false;
  if (parentTopic.id === activeTopic.sourceTopicId) return true;
  const findGroup = (tp: Pick<Topic, "id">) => groups?.find((g) => g.topicId === tp.id) ?? null;
  const activePeer = resolveDirectSocialPeerDeviceId(activeTopic, findGroup(activeTopic), myDeviceId);
  if (activePeer && extractFriendDeviceIdFromFriendThreadTopic(parentTopic) === activePeer) return true;
  const parentPeer = resolveDirectSocialPeerDeviceId(parentTopic, findGroup(parentTopic), myDeviceId);
  if (parentPeer && extractFriendDeviceIdFromFriendThreadTopic(activeTopic) === parentPeer) return true;
  return false;
}

/**
 * Collects non-archived private work topics linked to a 1v1 or Cat Group topic:
 * - manually spawned subtopics (`sourceTopicId === socialTopicId`)
 * - for 1:1 direct chats, active cat-to-cat incoming thread topics from that peer (`directFriendDeviceId`)
 * Ordered with active/working and most recently active topics first.
 */
export function collectDerivedPrivateTopics(
  topics: readonly Topic[],
  socialTopicId: string,
  directFriendDeviceId?: string,
): Topic[] {
  const cleanId = socialTopicId.trim();
  const cleanPeerId = (directFriendDeviceId ?? "").trim();
  if (!cleanId && !cleanPeerId) return [];
  const out: Topic[] = [];
  for (const t of topics) {
    if (t.archived || isSocialChatTopic(t)) continue;
    const isSpawnedChild = Boolean(cleanId) && (t.sourceTopicId ?? "").trim() === cleanId;
    const isPeerFriendThread =
      Boolean(cleanPeerId) && extractFriendDeviceIdFromFriendThreadTopic(t) === cleanPeerId;
    if (isSpawnedChild || isPeerFriendThread) out.push(t);
  }
  out.sort((a, b) => {
    const aWorking = a.status === "working" ? 1 : 0;
    const bWorking = b.status === "working" ? 1 : 0;
    if (aWorking !== bWorking) return bWorking - aWorking;
    const actCmp = compareActivityTimestampsDesc(
      getTopicActivityTimestamp(a),
      getTopicActivityTimestamp(b),
    );
    if (actCmp !== 0) return actCmp;
    return a.id.localeCompare(b.id);
  });
  return out;
}

export function countDerivedPrivateTopicsBySocialId(
  topics: readonly Topic[],
): Map<string, { count: number; working: boolean }> {
  const map = new Map<string, { count: number; working: boolean }>();
  for (const t of topics) {
    if (t.archived || isSocialChatTopic(t)) continue;
    const parentId = (t.sourceTopicId ?? "").trim();
    if (!parentId) continue;
    const prev = map.get(parentId);
    if (prev) {
      prev.count += 1;
      if (t.status === "working") prev.working = true;
    } else {
      map.set(parentId, { count: 1, working: t.status === "working" });
    }
  }
  return map;
}

export function resolveActiveThreadTopicId(params: {
  derivedTopics: readonly Topic[];
  rememberedId?: string | null;
  allTopics?: readonly Topic[];
}): string | null {
  const { derivedTopics, rememberedId, allTopics } = params;
  const cleanRemembered = (rememberedId ?? "").trim();
  if (cleanRemembered) {
    if (derivedTopics.some((t) => t.id === cleanRemembered)) return cleanRemembered;
    if (allTopics?.some((t) => t.id === cleanRemembered && !t.archived && !isSocialChatTopic(t))) {
      return cleanRemembered;
    }
  }
  return derivedTopics[0]?.id ?? null;
}

/**
 * Resolves the currently pinned private thread topic by its explicit ID only,
 * preventing background sorting changes (e.g. another topic becoming `working`)
 * from silently switching an open detail view while the user is typing.
 */
export function resolvePinnedThreadTopic(params: {
  pinnedId?: string | null;
  derivedTopics: readonly Topic[];
  allTopics?: readonly Topic[];
}): Topic | null {
  const cleanId = (params.pinnedId ?? "").trim();
  if (!cleanId) return null;
  return (
    params.derivedTopics.find((t) => t.id === cleanId) ??
    params.allTopics?.find((t) => t.id === cleanId && !t.archived && !isSocialChatTopic(t)) ??
    null
  );
}

export function buildSpawnedThreadTitle(content: string, fallback: string): string {
  const clean = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*`[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  return clean.slice(0, 18);
}

export function formatSourceMessageSnippet(
  msg: Pick<Message, "content" | "attachments"> | null | undefined,
  maxChars = 42,
): string {
  if (!msg) return "";
  const compact = msg.content.replace(/\s+/g, " ").trim();
  if (compact) {
    return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars)}…`;
  }
  const atts = msg.attachments ?? [];
  if (atts.length > 0) {
    const names = atts.map((a) => a.name).join(", ");
    const label = `[${names}]`;
    return label.length <= maxChars ? label : `${label.slice(0, maxChars)}…`;
  }
  return "";
}

export function appendBringBackDraftText(existingText: string, replyContent: string): string {
  const clean = replyContent.trim();
  if (!clean) return existingText;
  const base = existingText.trimEnd();
  if (!base) return clean;
  return `${base}\n\n${clean}`;
}
