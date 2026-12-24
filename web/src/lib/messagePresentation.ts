import {
  groupCatToAgent,
  parseGroupEventMeta,
  type CatGroupMember,
} from "./api/groups.ts";
import type { Agent, Locale, Message } from "./api/topicsTypes.ts";
import type { WorkCardRef } from "./api/works.ts";
import { isFlatFriendTopicMessage } from "./friendPrivacy.ts";
import { tr } from "./i18n.ts";
import { collectTimelineWorkRefs } from "./works.ts";

export type TimelineItem =
  | { kind: "message"; message: Message; workRefs?: WorkCardRef[] }
  | { kind: "dm_group"; id: string; messages: Message[] };

export interface GroupTimelineItemsOptions {
  topicExternalKey?: string;
  /** Collapses standalone work-publish system rows onto owning replies (desktop). */
  withWorkRedirects?: boolean;
}

export interface GroupTimelineItemsResult {
  items: TimelineItem[];
  redirects: Map<string, string>;
}

const DEFAULT_GROUP_CAT_COLOR = "#D97757";
const DEFAULT_GROUP_CAT_ADAPTER = "mock";

/**
 * Groups chronological messages into renderable timeline entries shared by desktop and mobile:
 * - Dedicated friend-topic messages stay flat (no DM fold box).
 * - Consecutive DM messages fold into a single `dm_group`.
 * - When `withWorkRedirects` is enabled, standalone work-publish system rows attach their
 *   `workRefs` to the owning reply and record ID redirects for jump/search navigation.
 */
export function groupTimelineItems(
  messages: readonly Message[],
  opts: GroupTimelineItemsOptions = {},
): GroupTimelineItemsResult {
  const items: TimelineItem[] = [];
  const workPlan = opts.withWorkRedirects
    ? collectTimelineWorkRefs(messages)
    : null;
  const byMessage = workPlan?.byMessage;
  const redirects = workPlan?.redirects ?? new Map<string, string>();

  for (const m of messages) {
    if (isFlatFriendTopicMessage(m, opts.topicExternalKey)) {
      const workRefs = byMessage?.get(m.id);
      items.push(workRefs ? { kind: "message", message: m, workRefs } : { kind: "message", message: m });
    } else if (m.channel === "dm") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "dm_group") {
        prev.messages.push(m);
      } else {
        items.push({ kind: "dm_group", id: `dm-${m.id}`, messages: [m] });
      }
    } else if (!redirects.has(m.id)) {
      const workRefs = byMessage?.get(m.id);
      items.push(workRefs ? { kind: "message", message: m, workRefs } : { kind: "message", message: m });
    }
  }
  return { items, redirects };
}

export type NormalizedGroupMessage =
  | {
      kind: "human";
      deviceId: string;
      ownerName: string;
      ownerAvatar?: string;
      ownerSeed: string;
      replyTo: string;
    }
  | {
      kind: "cat";
      deviceId: string;
      ownerName: string;
      ownerAvatar?: string;
      ownerSeed: string;
      catName: string;
      catAgent: Agent;
      replyTo: string;
    };

/**
 * Resolves a cat-group `group_message` event into normalized speaker identity & avatar metadata.
 * Prefers live `groupMembers` (real member displayName, HumanAvatar, and cat avatar/color/adapter)
 * and falls back cleanly to `eventMeta.title` / `senderName` when members are unavailable.
 */
export function normalizeGroupMessage(
  message: Pick<Message, "senderName" | "eventMeta">,
  groupMembers?: readonly CatGroupMember[],
  locale?: Locale,
): NormalizedGroupMessage {
  const gm = parseGroupEventMeta(message.eventMeta?.title);
  const matchedMember = gm.dev
    ? groupMembers?.find((mem) => mem.deviceId === gm.dev)
    : undefined;
  const fallbackSender = message.senderName?.trim() || "";
  const ownerName =
    matchedMember?.displayName?.trim() ||
    gm.owner ||
    fallbackSender ||
    tr("群友", "Member", locale);
  const ownerAvatar = matchedMember?.avatar;
  const ownerSeed = gm.dev || ownerName;

  if (gm.kind === "cat") {
    const catName = gm.cat || fallbackSender || tr("群友猫", "Group Cat", locale);
    const catKey = catName.trim().toLowerCase();
    const matchedCat = matchedMember?.cats?.find(
      (c) => c.name.trim().toLowerCase() === catKey,
    );
    const catAgent = groupCatToAgent({
      id: matchedCat?.id || `remote-${gm.dev}-${catName}`,
      name: catName,
      avatar: matchedCat?.avatar || "",
      color: matchedCat?.color || gm.color || DEFAULT_GROUP_CAT_COLOR,
      adapter: matchedCat?.adapter || gm.adapter || DEFAULT_GROUP_CAT_ADAPTER,
      model: matchedCat?.model,
    });
    return {
      kind: "cat",
      deviceId: gm.dev,
      ownerName,
      ownerAvatar,
      ownerSeed,
      catName,
      catAgent,
      replyTo: gm.replyTo,
    };
  }

  return {
    kind: "human",
    deviceId: gm.dev,
    ownerName,
    ownerAvatar,
    ownerSeed,
    replyTo: gm.replyTo,
  };
}

export function formatGroupCatByline(
  group: Pick<Extract<NormalizedGroupMessage, { kind: "cat" }>, "ownerName" | "replyTo">,
  locale?: Locale,
): string {
  const ownerTag = tr(`${group.ownerName}的猫`, `${group.ownerName}'s cat`, locale);
  if (!group.replyTo) return ownerTag;
  return `${ownerTag} · ${tr("回复", "re:", locale)} ${group.replyTo}`;
}

export interface TimelineMessageContext {
  topicExternalKey?: string;
  groupMembers?: readonly CatGroupMember[];
  locale?: Locale;
}

export type ClassifiedTimelineMessage =
  | { kind: "friend_glass" }
  | { kind: "user" }
  | { kind: "group_human"; group: Extract<NormalizedGroupMessage, { kind: "human" }> }
  | { kind: "group_cat"; group: Extract<NormalizedGroupMessage, { kind: "cat" }> }
  | { kind: "event" }
  | { kind: "schedule" }
  | { kind: "system" }
  | { kind: "agent" };

/**
 * Single source of truth for dispatching any timeline message into its display variant
 * across both desktop and mobile renderers.
 */
export function classifyTimelineMessage(
  message: Pick<Message, "channel" | "senderType" | "senderName" | "peerTopicId" | "eventMeta">,
  ctx: TimelineMessageContext = {},
): ClassifiedTimelineMessage {
  if (isFlatFriendTopicMessage(message, ctx.topicExternalKey)) {
    return { kind: "friend_glass" };
  }
  if (message.senderType === "user") {
    return { kind: "user" };
  }
  if (message.senderType === "event") {
    if (message.eventMeta?.eventType === "group_message") {
      const group = normalizeGroupMessage(message, ctx.groupMembers, ctx.locale);
      return group.kind === "cat"
        ? { kind: "group_cat", group }
        : { kind: "group_human", group };
    }
    return { kind: "event" };
  }
  if (message.senderType === "schedule") {
    return { kind: "schedule" };
  }
  if (message.senderType === "system") {
    return { kind: "system" };
  }
  return { kind: "agent" };
}
