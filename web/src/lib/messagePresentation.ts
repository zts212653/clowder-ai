import {
  groupCatToAgent,
  parseGroupEventMeta,
  type CatGroupMember,
} from "./api/groups.ts";
import type { Agent, Locale, Message } from "./api/topicsTypes.ts";
import type { WorkCardRef } from "./api/works.ts";
import { isFlatFriendTopicMessage } from "./friendPrivacy.ts";
import { tr } from "./i18n.ts";
import { isAdjacentApprovalReceipt } from "./systemMessage.ts";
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
      const prev = items[items.length - 1];
      if (prev?.kind === "message" && isAdjacentApprovalReceipt(prev.message, m)) {
        redirects.set(m.id, prev.message.id);
        continue;
      }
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
      replyTo: string;
    }
  | {
      kind: "cat";
      deviceId: string;
      ownerName: string;
      ownerAvatar?: string;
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

// Match only generated first-turn bylines, including legacy rows without a member ID.
export function dispatchByline(m: { senderType: string; agentId?: string; senderName?: string; seq?: number; channel?: string }) {
  if (m.senderType !== "user" || m.seq !== 1 || m.channel !== "public") return;
  if (m.agentId === "system:agent-spawn") {
    const name = tr("未知成员", "Unknown member");
    return { original: tr("未知成员（派单）", "Unknown member (Assignment)"), name, label: tr("派单", "Assignment") };
  }
  const match = /^(.+)(?:（(派生任务|伙伴转派|转派任务)）| \((Spawned|Companion handoff|Delegated)\))$/s.exec(m.senderName ?? "");
  if (match) return { original: match[0], name: match[1], label: match[2] ?? match[3] };
}

type DispatchSpeaker = {
  kind: "dispatch";
  catName: string;
  label: string;
  catAgent: Pick<Agent, "name" | "displayName" | "avatar" | "color" | "adapter">;
  known: boolean;
};

export type TimelineSpeaker = NormalizedGroupMessage | DispatchSpeaker;

export function speakerContent(speaker: TimelineSpeaker, content: string) {
  return speaker.kind === "dispatch" && content === "-"
    ? tr("这条派单只保存了 `-`", "Only `-` was saved for this assignment")
    : content;
}

export interface TimelineMessageContext {
  agentMap?: ReadonlyMap<string, Agent>;
  topicExternalKey?: string;
  groupMembers?: readonly CatGroupMember[];
  locale?: Locale;
}

export type ClassifiedTimelineMessage =
  | { kind: "friend_glass" }
  | { kind: "user" }
  | { kind: "dispatch"; group: DispatchSpeaker }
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
  message: Pick<Message, "seq" | "agentId" | "channel" | "senderType" | "senderName" | "peerTopicId" | "eventMeta">,
  ctx: TimelineMessageContext = {},
): ClassifiedTimelineMessage {
  if (isFlatFriendTopicMessage(message, ctx.topicExternalKey)) {
    return { kind: "friend_glass" };
  }
  if (message.senderType === "user") {
    const byline = dispatchByline(message);
    if (byline) {
      const id = message.agentId;
      const agent = id && id !== "system:agent-spawn" ? ctx.agentMap?.get(id) : undefined;
      return { kind: "dispatch", group: {
        kind: "dispatch", catName: byline.name, label: byline.label, known: !!agent,
        catAgent: agent ?? { displayName: byline.name, name: "", avatar: "mono:?", color: "", adapter: "" },
      } };
    }
    return { kind: "user" };
  }
  if (message.senderType === "event") {
    if (
      message.eventMeta?.eventType === "group_message" ||
      message.eventMeta?.eventType === "friend_direct"
    ) {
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
