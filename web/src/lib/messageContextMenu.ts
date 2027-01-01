import type {
  Agent,
  CatGroupMember,
  CatGroupView,
  Locale,
  Message,
} from "./api.ts";
import type { ContextMenuEntry } from "./contextMenu.ts";
import {
  formatGroupHumanMentionHandle,
  GROUP_REMOTE_CAT_ID_PREFIX,
  resolveGroupMemberOwnerTags,
} from "./groupMentions.ts";
import { tr } from "./i18n.ts";
import { getUserPrimaryCopyMode } from "./messageCopy.ts";
import { classifyTimelineMessage, speakerContent } from "./messagePresentation.ts";
import { normalizeSelectedQuoteText } from "./selectionQuote.ts";

export interface MessageContextMenuActions {
  onCopySelectedText?: (text: string) => void;
  onQuoteSelectedText?: (selectedText: string) => void;
  onQuoteMessage?: (message: Message) => void;
  onCopyContent?: (msgId: string, text: string) => void;
  onCopyUserMessage?: (message: Message) => void;
  onReuseUserMessage?: (message: Message) => void;
  onMention?: (handle: string) => void;
  onSpawnFromMessage?: (message: Message) => void;
}

export interface BuildMessageContextMenuInput {
  message: Message;
  topicExternalKey?: string;
  locale: Locale;
  agentMap: ReadonlyMap<string, Agent>;
  mentionAgents?: readonly Agent[];
  groupMembers?: readonly CatGroupMember[];
  activeGroup?: CatGroupView | null;
  myDeviceId?: string;
  isOptimistic: boolean;
  selectedText?: string;
  actions: MessageContextMenuActions;
}

/**
 * The `@` handle for whoever sent this message, shared by the context menu and avatar/name clicks.
 * Empty when a mention would reach nobody, e.g. the sender has left the group.
 */
export function resolveMessageMentionHandle(
  classified: ReturnType<typeof classifyTimelineMessage>,
  message: Pick<Message, "agentId">,
  input: Pick<
    BuildMessageContextMenuInput,
    "agentMap" | "mentionAgents" | "groupMembers" | "activeGroup" | "myDeviceId"
  >,
): string {
  if (classified.kind === "group_human") {
    if (
      !input.activeGroup ||
      input.activeGroup.isDirect ||
      !classified.group.deviceId ||
      classified.group.deviceId === input.myDeviceId
    ) {
      return "";
    }
    const ownerTag =
      (input.groupMembers
        ? resolveGroupMemberOwnerTags(input.groupMembers).get(classified.group.deviceId)
        : undefined) ?? classified.group.ownerName;
    return formatGroupHumanMentionHandle(ownerTag);
  }

  if (classified.kind === "group_cat" && classified.group.deviceId !== input.myDeviceId) {
    const prefix = `${GROUP_REMOTE_CAT_ID_PREFIX}${classified.group.deviceId}:`;
    const catId = classified.group.catAgent.id?.trim() ?? "";
    const exactId = catId && !catId.startsWith("remote-") ? `${prefix}${catId}` : "";
    const catKey = classified.group.catName.trim().toLowerCase();
    const catDashKey = catKey.replace(/\s+/g, "-");

    const byId = exactId
      ? input.mentionAgents?.find((a) => a.id === exactId)
      : undefined;
    if (byId?.name.trim()) return byId.name.trim();

    const matched = input.mentionAgents?.find((a) => {
      if (!a.id.startsWith(prefix)) return false;
      const slash = a.name.indexOf("/");
      const bare = (slash >= 0 ? a.name.slice(slash + 1) : a.name).trim().toLowerCase();
      return bare === catKey || bare === catDashKey;
    });
    return matched?.name.trim() ?? "";
  }

  // My own cat: a reply is an agent message, a CLI group send arrives as a group event.
  const myCatId =
    classified.kind === "group_cat"
      ? classified.group.catAgent.id
      : classified.kind === "agent"
        ? message.agentId
        : "";
  if (myCatId) {
    // The backend only wakes my cats that are in this group.
    if (input.activeGroup && !input.activeGroup.myCatIds.includes(myCatId)) return "";
    const mentionMatch = input.mentionAgents?.find((a) => a.id === myCatId);
    if (mentionMatch?.name.trim()) return mentionMatch.name.trim();
    if (!input.activeGroup) {
      const ag = input.agentMap.get(myCatId);
      return ag?.name.trim() || "";
    }
  }

  return "";
}

/**
 * Pure builder for the unified message context menu across work topics,
 * Cat Groups (human & cat messages), 1:1 friend chats, DMs, and system rows.
 */
export function buildMessageContextMenuItems(
  input: BuildMessageContextMenuInput,
): ContextMenuEntry[] {
  const { message: m, locale, isOptimistic, actions } = input;
  const L = (zh: string, en: string) => tr(zh, en, locale);
  const classified = classifyTimelineMessage(m, {
    agentMap: input.agentMap,
    topicExternalKey: input.topicExternalKey,
    groupMembers: input.groupMembers,
    locale,
  });

  const isStreaming = m.status === "streaming";
  const isDmChannel = m.channel === "dm";
  const atts = m.attachments ?? [];
  const hasAttachments = atts.length > 0;
  const displayContent =
    classified.kind === "dispatch" ||
    classified.kind === "group_cat" ||
    classified.kind === "group_human"
      ? speakerContent(classified.group, m.content)
      : m.content;
  const hasText = displayContent.trim().length > 0;
  const isConversational =
    classified.kind === "user" ||
    classified.kind === "agent" ||
    classified.kind === "group_human" ||
    classified.kind === "group_cat" ||
    classified.kind === "dispatch";

  const entries: ContextMenuEntry[] = [];

  // 1) Active text selection inside this message takes top priority.
  const normalizedSelection = normalizeSelectedQuoteText(input.selectedText ?? "");
  if (normalizedSelection) {
    if (!isOptimistic && !isStreaming && !isDmChannel && actions.onQuoteSelectedText) {
      entries.push({
        kind: "item",
        id: "msg-quote-selection",
        label: L("引用选中文字", "Quote selection"),
        icon: "quote",
        onSelect: () => actions.onQuoteSelectedText?.(normalizedSelection),
      });
    }
    if (actions.onCopySelectedText) {
      entries.push({
        kind: "item",
        id: "msg-copy-selection",
        label: L("复制选中文字", "Copy selection"),
        icon: "copy",
        onSelect: () => actions.onCopySelectedText?.(input.selectedText ?? normalizedSelection),
      });
    }
    entries.push({ kind: "separator" });
  }

  // 2) Quote whole message (work topics, Cat Groups, 1:1 friend chats).
  if (
    !isOptimistic &&
    !isStreaming &&
    !isDmChannel &&
    isConversational &&
    (hasText || hasAttachments) &&
    actions.onQuoteMessage
  ) {
    entries.push({
      kind: "item",
      id: "msg-quote",
      label: L("引用消息", "Quote message"),
      icon: "reply",
      onSelect: () => actions.onQuoteMessage?.(m),
    });
  }

  // 3) Copy message content (preserves rich user copy with images/attachments).
  if (classified.kind === "user") {
    const copyMode = getUserPrimaryCopyMode(m.content, atts);
    if (copyMode !== "none" && (actions.onCopyUserMessage || actions.onCopyContent)) {
      const copyLabel =
        copyMode === "single-image"
          ? L("复制图片", "Copy image")
          : copyMode === "composite"
            ? L("复制消息（含附件）", "Copy message & attachments")
            : L("复制消息", "Copy message");
      entries.push({
        kind: "item",
        id: "msg-copy",
        label: copyLabel,
        icon: "copy",
        onSelect: () => {
          if (actions.onCopyUserMessage) actions.onCopyUserMessage(m);
          else actions.onCopyContent?.(m.id, m.content);
        },
      });
    }
  } else if (hasText && actions.onCopyContent) {
    entries.push({
      kind: "item",
      id: "msg-copy",
      label: classified.kind === "agent" ? L("复制回复", "Copy reply") : L("复制消息", "Copy message"),
      icon: "copy",
      onSelect: () => actions.onCopyContent?.(m.id, displayContent),
    });
  }

  // 4) Quick @mention for group peers, group cats, or topic cats.
  const mentionHandle =
    !isOptimistic && !isDmChannel && actions.onMention
      ? resolveMessageMentionHandle(classified, m, input)
      : "";
  if (mentionHandle) {
    entries.push({
      kind: "item",
      id: "msg-mention",
      label: `@${mentionHandle}`,
      icon: "at",
      onSelect: () => actions.onMention?.(mentionHandle),
    });
  }

  // 5) Secondary actions (reuse into composer / spawn subtopic).
  const secondary: ContextMenuEntry[] = [];
  if (
    classified.kind === "user" &&
    !isOptimistic &&
    actions.onReuseUserMessage &&
    (hasText || hasAttachments)
  ) {
    secondary.push({
      kind: "item",
      id: "msg-reuse",
      label: hasAttachments
        ? L("带附件装入输入框", "Load message & attachments")
        : L("装入输入框编辑", "Edit in composer"),
      icon: "reuse",
      onSelect: () => actions.onReuseUserMessage?.(m),
    });
  }
  if (
    !isOptimistic &&
    !isStreaming &&
    !isDmChannel &&
    isConversational &&
    actions.onSpawnFromMessage
  ) {
    secondary.push({
      kind: "item",
      id: "msg-spawn",
      label: L("从此消息开子话题", "Spawn subtopic from message"),
      icon: "branch",
      onSelect: () => actions.onSpawnFromMessage?.(m),
    });
  }

  if (secondary.length > 0) {
    entries.push({ kind: "separator" });
    entries.push(...secondary);
  }

  return entries;
}
