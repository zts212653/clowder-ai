import type { Agent, Topic } from "../../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";

export function TopicRowBadge({
  pendingCount,
  ownUnreadCount,
  collapsedDescUnread = 0,
  muted = false,
  L,
}: {
  pendingCount: number;
  ownUnreadCount: number;
  collapsedDescUnread?: number;
  muted?: boolean;
  L: (zh: string, en: string) => string;
}) {
  const totalUnreadCount = ownUnreadCount + collapsedDescUnread;
  const unreadTitle =
    ownUnreadCount > 0 && collapsedDescUnread > 0
      ? L(
          `本话题 ${ownUnreadCount} 条 · 子话题 ${collapsedDescUnread} 条未读`,
          `${ownUnreadCount} unread here · ${collapsedDescUnread} in subtopics`,
        )
      : collapsedDescUnread > 0
        ? L(
            `子话题共 ${collapsedDescUnread} 条未读消息`,
            `${collapsedDescUnread} unread in subtopics`,
          )
        : L(`${ownUnreadCount} 条未读消息`, `${ownUnreadCount} unread messages`);
  const needsDecision = pendingCount > 0;
  const badgeTitle = [
    needsDecision ? L(`${pendingCount} 项待审批/拍板`, `${pendingCount} pending approvals/decisions`) : "",
    totalUnreadCount > 0 ? unreadTitle : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (muted) {
    if (needsDecision) {
      return (
        <span className="topic-row-unread is-attention" title={badgeTitle}>
          {pendingCount > 99 ? "99+" : pendingCount}
        </span>
      );
    }
    if (totalUnreadCount > 0) {
      return <span className="muted-unread-dot" title={unreadTitle} aria-label={unreadTitle} />;
    }
    return null;
  }
  const badgeCount = totalUnreadCount || pendingCount;
  if (badgeCount <= 0) return null;
  return (
    <span className={`topic-row-unread${needsDecision ? " is-attention" : ""}`} title={badgeTitle}>
      {badgeCount > 99 ? "99+" : badgeCount}
    </span>
  );
}

export function TopicParticipants({ topic, members, renamingId }: {
  topic: Topic;
  members: ReadonlyMap<string, Agent>;
  renamingId: string | null;
}) {
  if (topic.archived || renamingId === topic.id) return null;
  const active = new Set(topic.activeAgentIds);
  const ids = new Set([...active, ...(topic.participantAgentIds ?? [])]);
  const known = [...ids].map(id => members.get(id)).filter((a): a is Agent => !!a);
  if (!known.length) return null;
  return (
    <span className="theme-members" title={known.map(a => a.displayName || a.name).join(" · ")}>
      {known.slice(0, 2).map(a => (
        <span className={active.has(a.id) ? "is-active" : undefined} key={a.id}>
          <AgentAvatar agent={a} size={AVATAR_SIZE.compact} showHarnessCorner={false} />
        </span>
      ))}
      {known.length > 2 && <small>+{known.length - 2}</small>}
    </span>
  );
}
