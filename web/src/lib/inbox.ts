import { isHiddenSubtopic } from "./topicFilter.ts";
import type { Approval, Message, Topic } from "./api";
import { isGroupTopic } from "./api/groups.ts";
import { isFriendTopic } from "./api/topicsTypes.ts";
import { isReopenableApproval } from "./approvalCard.ts";
import { tr } from "./i18n.ts";
import { getTopicDisplayTitle } from "./topicTitle.ts";

export interface InboxPendingEntry {
  key: string;
  kind: "action" | "decision" | "ping" | "error";
  topicId: string;
  topicTitle: string;
  focusMessageId?: string;
  agentId?: string;
  title: string;
  badgeLabel: string;
  timestamp: string;
  approval?: Approval;
  topic?: Topic;
}

/**
 * Merges pending structured approvals with non-archived, non-group `needs_reply` / `error` topics.
 * Cat-group attention (`@me` pings / errors) stays in the sidebar Cat Groups section rather than
 * cluttering Inbox, while structured `approve` / `ask` cards raised inside a group still surface
 * via `pendingApprovals`.
 * Topics that already have a pending approval are not duplicated as generic `ping` rows,
 * while explicit `error` topics always remain surfaced.
 */
export function buildInboxPendingEntries(
  pendingApprovals: Approval[],
  topics: Topic[],
): InboxPendingEntry[] {
  const entries: InboxPendingEntry[] = [];
  const topicsWithPendingApprovals = new Set<string>();

  for (const a of pendingApprovals) {
    // Pending cards, plus approved+failed evolution cards the server surfaces here as
    // "needs re-confirm" (they are actionable: reopen → review latest → re-confirm).
    if (a.status !== "pending" && !isReopenableApproval(a)) continue;
    topicsWithPendingApprovals.add(a.topicId);
    const reconfirm = isReopenableApproval(a);
    entries.push({
      key: `apr:${a.id}`,
      kind: a.kind === "decision" ? "decision" : "action",
      topicId: a.topicId,
      topicTitle: a.topicTitle || tr("未命名话题", "Untitled topic"),
      focusMessageId: a.cardMessageId || a.sourceMessageId || undefined,
      agentId: a.agentId || undefined,
      title: reconfirm ? tr(`${a.title}（待重新确认）`, `${a.title} (needs re-confirm)`) : a.title,
      badgeLabel: reconfirm
        ? tr("待重新确认", "Needs re-confirm")
        : a.actionLabel ||
          (a.kind === "decision" ? tr("方案拍板", "Decision") : tr("系统审批", "Approval")),
      timestamp: a.createdAt,
      approval: a,
    });
  }

  for (const tp of topics) {
    if (isHiddenSubtopic(tp) || tp.archived || isGroupTopic(tp) || isFriendTopic(tp)) continue;
    if (tp.status === "error") {
      entries.push({
        key: `err:${tp.id}`,
        kind: "error",
        topicId: tp.id,
        topicTitle: getTopicDisplayTitle(tp.title),
        focusMessageId: tp.attentionMessageId || undefined,
        agentId: tp.attentionAgentId || undefined,
        title:
          tp.statusNote || tp.needsReplyNote || tr("话题运行异常，需要处理", "Topic error needs attention"),
        badgeLabel: tr("出错", "Error"),
        timestamp: tp.attentionAt || tp.updatedAt,
        topic: tp,
      });
    } else if (tp.status === "needs_reply" && !topicsWithPendingApprovals.has(tp.id)) {
      entries.push({
        key: `ping:${tp.id}`,
        kind: "ping",
        topicId: tp.id,
        topicTitle: getTopicDisplayTitle(tp.title),
        focusMessageId: tp.attentionMessageId || undefined,
        agentId: tp.attentionAgentId || tp.leadAgentId || undefined,
        title: tp.needsReplyNote || tp.statusNote || tr("需要你回复", "Needs your reply"),
        badgeLabel: tr("@ 我", "@ Me"),
        timestamp: tp.updatedAt,
        topic: tp,
      });
    }
  }

  entries.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));
  return entries;
}

/**
 * Resolves ordered, deduplicated message IDs that explain why a topic currently
 * needs user attention (pending approval/decision cards, @me ping, error, or
 * notify event). Shared across desktop topbar, mobile header, and notifications.
 */
export function resolveTopicAttentionTargets(
  topic: Topic | null | undefined,
  pendingApprovals: readonly Approval[],
  messages?: readonly Message[],
): string[] {
  if (!topic || topic.archived) return [];
  const targets: string[] = [];
  const seen = new Set<string>();
  const push = (id?: string | null) => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    targets.push(trimmed);
  };

  if (topic.status === "error") {
    if (topic.attentionAt && !topic.attentionMessageId?.trim()) return targets;
    push(topic.attentionMessageId);
    if (messages) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m.channel !== "dm" && (m.status === "error" || m.status === "interrupted")) {
          push(m.id);
        }
      }
    }
    return targets;
  }

  const topicPending = pendingApprovals
    .filter((a) => a.status === "pending" && a.topicId === topic.id)
    .slice()
    .sort((a, b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || ""));
  for (const a of topicPending) {
    push(a.cardMessageId || a.sourceMessageId);
  }
  push(topic.attentionMessageId);

  if (targets.length === 0 && messages && (topic.status === "needs_reply" || Boolean(topic.needsReplyNote))) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.channel === "dm") continue;
      if (m.pingReason || m.status === "interrupted" || (m.senderType === "event" && m.routingNote)) {
        push(m.id);
        break;
      }
    }
    if (targets.length === 0) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m.channel !== "dm" && m.senderType !== "user") {
          push(m.id);
          break;
        }
      }
    }
  }
  return targets;
}

export function resolveTopicPrimaryAttentionMessageId(
  topic: Topic | null | undefined,
  pendingApprovals: readonly Approval[],
  messages?: readonly Message[],
): string | undefined {
  return resolveTopicAttentionTargets(topic, pendingApprovals, messages)[0];
}

export interface UnreadBadgeOptions {
  /**
   * Currently visible & focused chat topic ID; plain unread messages on this
   * topic are excluded while the user is actively viewing it (preventing brief
   * badge flicker before `markTopicRead` completes), while explicit inbox
   * pending items on that topic still count.
   */
  activeViewedTopicId?: string | null;
}

export function topicNeedsReadSync(tp: Topic | null | undefined): boolean {
  if (!tp || tp.archived) return false;
  if ((tp.unreadCount ?? 0) > 0) return true;
  return (
    (isGroupTopic(tp) || isFriendTopic(tp)) &&
    (tp.status === "needs_reply" || tp.status === "error" || Boolean((tp.needsReplyNote ?? "").trim()))
  );
}

/**
 * Inbox placement for a single approval, shared by the live `approval_updated` SSE merge and
 * the pending-entry builder so both agree with the server's inbox: pending cards and
 * approved-but-failed evolution cards ("needs re-confirm", reopenable) belong to the pending
 * list; everything else belongs to history. Without this a live SSE for a reopenable card would
 * move it to history while the next refresh puts it back in pending.
 */
export function approvalBelongsToPending(
  a: Pick<Approval, "kind" | "status"> & Partial<Pick<Approval, "actionType" | "execStatus">>,
): boolean {
  return a.status === "pending" || isReopenableApproval(a);
}

/**
 * Counts distinct attention-worthy topics for Dock / taskbar / menu-bar / tab
 * unread badges:
 * - all pending inbox items (approvals, decisions, @me pings, errors)
 * - all non-archived topics with unread messages (`unreadCount > 0`)
 * Deduplicated by topic ID so a topic with both unread messages and an inbox
 * item counts once.
 */
export function countUnreadBadgeTopics(
  pendingApprovals: Approval[],
  topics: Topic[],
  opts?: UnreadBadgeOptions,
): number {
  const keys = new Set<string>();
  for (const entry of buildInboxPendingEntries(pendingApprovals, topics)) {
    keys.add(entry.topicId || entry.key);
  }
  const activeViewed = opts?.activeViewedTopicId ?? null;
  for (const tp of topics) {
    if (tp.archived || isHiddenSubtopic(tp)) continue;
    const hasUnread = (tp.unreadCount ?? 0) > 0;
    const hasGroupAttention =
      (isGroupTopic(tp) || isFriendTopic(tp)) && (tp.status === "needs_reply" || tp.status === "error");
    if (!hasUnread && !hasGroupAttention) continue;
    if (activeViewed && tp.id === activeViewed) continue;
    keys.add(tp.id);
  }
  return keys.size;
}

export function formatDocumentTitleWithBadge(count: number, baseTitle = "Clowder AI"): string {
  const title = baseTitle.trim() || "Clowder AI";
  if (!Number.isFinite(count) || count <= 0) return title;
  const normalized = Math.floor(count);
  const badge = normalized > 99 ? "99+" : String(normalized);
  return `(${badge}) ${title}`;
}

export interface InboxPopoverRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface InboxPopoverPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * Computes fixed-position coordinates for the floating inbox popover anchored
 * to the right of the sidebar "收件箱" button while keeping it inside viewport
 * bounds on narrow or short windows.
 */
export function computeInboxPopoverPosition(
  anchor: InboxPopoverRect | null,
  viewport: { width: number; height: number },
): InboxPopoverPosition {
  const margin = 12;
  const gap = 10;
  const vw = Math.max(320, Math.floor(viewport.width));
  const vh = Math.max(320, Math.floor(viewport.height));
  const width = Math.min(352, Math.max(268, vw - margin * 2));

  const rawLeft = anchor ? anchor.right + gap : 296;
  const left = Math.max(margin, Math.min(rawLeft, vw - width - margin));

  const rawTop = anchor ? anchor.top - 6 : 56;
  const minHeight = Math.min(260, vh - margin * 2);
  const top = Math.max(margin, Math.min(rawTop, vh - minHeight - margin));
  const maxHeight = Math.max(minHeight, Math.min(560, vh - top - 16));

  return {
    top: Math.round(top),
    left: Math.round(left),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}
