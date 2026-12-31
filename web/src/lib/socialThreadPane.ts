import type { Message, Topic } from "./api/topicsTypes.ts";
import { isSocialChatTopic } from "./friendPrivacy.ts";
import { clampPaneWidth, type PaneWidthSpec } from "./paneWidth.ts";
import { compareActivityTimestampsDesc, getTopicActivityTimestamp } from "./topicFilter.ts";

export type SocialThreadViewMode = "list" | "detail";

export const SOCIAL_THREAD_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-social-thread-width",
  defaultWidth: 404,
  minWidth: 320,
  maxWidth: 640,
};

/**
 * Below this viewport width, opening the right private thread pane in Social Hub
 * automatically collapses the left 288px conversation list so both chats keep
 * comfortable reading width.
 */
export const SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX = 1120;

export function getSocialThreadMaxWidth(viewportWidth: number, railVisible: boolean): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return SOCIAL_THREAD_WIDTH_SPEC.maxWidth;
  }
  const reservedChrome = railVisible ? 44 + 288 + 320 + 36 : 44 + 300 + 36;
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
 * Collects non-archived private work topics spawned from a specific 1v1 or Cat Group topic,
 * ordered with active/attention topics and most recently active topics first.
 */
export function collectDerivedPrivateTopics(
  topics: readonly Topic[],
  socialTopicId: string,
): Topic[] {
  const cleanId = socialTopicId.trim();
  if (!cleanId) return [];
  const out: Topic[] = [];
  for (const t of topics) {
    if (t.archived || isSocialChatTopic(t)) continue;
    if ((t.sourceTopicId ?? "").trim() === cleanId) out.push(t);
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
