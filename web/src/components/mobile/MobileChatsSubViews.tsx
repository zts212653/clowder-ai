import {
  Archive,
  Bell,
  BellOff,
  ChevronRight,
  Folder,
  Mail,
  MailOpen,
  MessageCircle,
  Pin,
  PinOff,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useMemo } from "react";
import {
  isSocialChatTopic,
  type Agent,
  type MessageSearchHit,
  type Project,
  type Topic,
} from "../../lib/api";
import { isHiddenSubtopic } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { MobileBottomSheet } from "./MobileBottomSheet";

export const GENERAL_PROJECT_ID = "__general__";

export interface MobileChatsDrill {
  kind: "project" | "status";
  key: string;
  title: string;
}

export function MessageSearchHitsSection({
  hits,
  searching,
  agentById,
  L,
  onSelectHit,
}: {
  hits: MessageSearchHit[];
  searching: boolean;
  agentById: Map<string, Agent>;
  L: (zh: string, en: string) => string;
  onSelectHit: (topicId: string, messageId: string, targetSeq?: number) => void;
}) {
  return (
    <>
      <div className="m-wx-sec-hd">
        <span>{L("匹配聊天内容", "Matching messages")}</span>
        <span>{searching ? L("搜索中…", "Searching…") : hits.length}</span>
      </div>
      {hits.length > 0 ? (
        <div className="m-wx-dir-group">
          {hits.map((hit) => {
            const ag = hit.agentId ? agentById.get(hit.agentId) : undefined;
            return (
              <button
                key={`${hit.topicId}:${hit.messageId}`}
                type="button"
                className="m-wx-dir-row m-search-hit-row"
                onClick={() => onSelectHit(hit.topicId, hit.messageId, hit.seq)}
              >
                {ag ? (
                  <AgentAvatar agent={ag} size={AVATAR_SIZE.list} showHarnessCorner={false} />
                ) : (
                  <span className="m-bs-row-dotwrap"><Search size={14} /></span>
                )}
                <span className="m-wx-dir-body">
                  <span className="m-wx-dir-name">
                    <span>{getTopicDisplayTitle(hit.topicTitle, L)}</span>
                  </span>
                  <span className="m-search-hit-snippet">{hit.snippet}</span>
                </span>
              </button>
            );
          })}
        </div>
      ) : !searching ? (
        <div className="m-bs-empty">{L("没有匹配的聊天记录", "No matching messages")}</div>
      ) : null}
    </>
  );
}

export function MobileProjectsDirectory({
  topicPendingCounts,
  topics,
  projects,
  L,
  onDrill,
}: {
  topics: Topic[];
  projects: Project[];
  L: (zh: string, en: string) => string;
  topicPendingCounts: ReadonlyMap<string, number>;
  onDrill: (drill: MobileChatsDrill) => void;
}) {
  const workspaceTopics = useMemo(
    () => topics.filter((t) => !t.archived && !isSocialChatTopic(t)),
    [topics],
  );
  const workingCount = workspaceTopics.filter((t) => t.status === "working").length;
  const attentionCount = workspaceTopics.filter(
    (t) => t.status === "needs_reply" || t.status === "error",
  ).length;
  const visible = (t: Topic) => !isHiddenSubtopic(t, topicPendingCounts);
  const generalCount = workspaceTopics.filter((t) => visible(t) && t.projects.length === 0).length;

  return (
    <div className="m-wx-dir-scroll">
      <div className="m-wx-dir-group">
        <button
          type="button"
          className="m-wx-dir-row"
          onClick={() => onDrill({ kind: "status", key: "active", title: L("干活中", "Working") })}
        >
          <span className="m-wx-dir-ico is-green"><Sparkles size={17} strokeWidth={1.9} /></span>
          <span className="m-wx-dir-body">
            <span className="m-wx-dir-name"><span>{L("干活中", "Working")}</span></span>
            <span className="m-wx-dir-sub">
              {workingCount > 0 ? L(`${workingCount} 条话题正在执行`, `${workingCount} active topics`) : L("当前全部空闲", "All idle")}
            </span>
          </span>
          {workingCount > 0 ? <span className="m-wx-badge is-working">{workingCount}</span> : <ChevronRight size={15} className="m-wx-dir-chev" />}
        </button>

        <button
          type="button"
          className="m-wx-dir-row"
          onClick={() => onDrill({ kind: "status", key: "needs_reply", title: L("待你处理", "Needs attention") })}
        >
          <span className="m-wx-dir-ico is-amber"><Bell size={17} strokeWidth={1.9} /></span>
          <span className="m-wx-dir-body">
            <span className="m-wx-dir-name"><span>{L("待你处理", "Needs attention")}</span></span>
            <span className="m-wx-dir-sub">
              {attentionCount > 0 ? L("等你拍板或报错重试", "Waiting for reply or retry") : L("全部已处理", "All caught up")}
            </span>
          </span>
          {attentionCount > 0 ? <span className="m-wx-badge is-error">{attentionCount}</span> : <ChevronRight size={15} className="m-wx-dir-chev" />}
        </button>

        <button
          type="button"
          className="m-wx-dir-row"
          onClick={() => onDrill({ kind: "project", key: GENERAL_PROJECT_ID, title: L("纯讨论与好友来信", "General & Friend Threads") })}
        >
          <span className="m-wx-dir-ico is-slate"><ChatBubbleIcon size={17} strokeWidth={1.9} /></span>
          <span className="m-wx-dir-body">
            <span className="m-wx-dir-name"><span>{L("纯讨论与好友来信", "General & Friend Threads")}</span></span>
            <span className="m-wx-dir-sub">{L(`${generalCount} 条未绑定项目的话题`, `${generalCount} standalone topics`)}</span>
          </span>
          <ChevronRight size={15} className="m-wx-dir-chev" />
        </button>
      </div>

      <div className="m-wx-sec-hd">
        <span>{L(`代码项目 · ${projects.length}`, `Projects · ${projects.length}`)}</span>
      </div>

      <div className="m-wx-dir-group">
        {projects.length === 0 ? (
          <div className="m-bs-empty">{L("还没有添加代码项目", "No projects yet")}</div>
        ) : (
          projects.map((p) => {
            const members = workspaceTopics.filter((t) => t.projects.some((tp) => tp.id === p.id));
            const pTopics = members.filter(visible);
            const pUnread = pTopics.reduce((sum, t) => sum + (t.muted ? 0 : t.unreadCount), 0);
            const pWorking = members.some((t) => t.status === "working");
            const latest = pTopics[0];
            return (
              <button
                key={p.id}
                type="button"
                className="m-wx-dir-row"
                onClick={() => onDrill({ kind: "project", key: p.id, title: p.name })}
              >
                <span className="m-wx-dir-ico is-proj"><Folder size={17} strokeWidth={1.9} /></span>
                <span className="m-wx-dir-body">
                  <span className="m-wx-dir-name"><span>{p.name}</span></span>
                  <span className="m-wx-dir-sub">
                    {L(`${pTopics.length} 条话题`, `${pTopics.length} topics`)}
                    {latest ? ` · ${getTopicDisplayTitle(latest.title, L)}` : ""}
                  </span>
                </span>
                <span className="m-wx-tail">
                  {pWorking && <span className="m-wx-work-dot" aria-hidden="true" />}
                  {pUnread > 0 ? <span className="m-wx-badge">{pUnread > 99 ? "99+" : pUnread}</span> : <ChevronRight size={15} className="m-wx-dir-chev" />}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export function MobileTopicActionSheet({
  topic,
  busy,
  friendPeerName,
  openingFriend = false,
  onOpenFriendChat,
  L,
  onClose,
  onTogglePin,
  onToggleRead,
  onToggleMute,
  onArchive,
}: {
  topic: Topic | null;
  busy: boolean;
  friendPeerName?: string;
  openingFriend?: boolean;
  onOpenFriendChat?: () => void;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onTogglePin: (t: Topic) => void;
  onToggleRead: (t: Topic) => void;
  onToggleMute: (t: Topic) => void;
  onArchive: (t: Topic) => void;
}) {
  return (
    <MobileBottomSheet
      open={Boolean(topic)}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("话题操作", "Topic actions")}
      header={
        <>
          <h3>{topic ? getTopicDisplayTitle(topic.title, L) : ""}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {topic && (
        <div className="m-bs-group">
          {friendPeerName && onOpenFriendChat && (
            <>
              <button type="button" className="m-bs-row" disabled={busy || openingFriend} aria-busy={openingFriend || undefined} onClick={onOpenFriendChat}>
                <span className="m-bs-row-ico"><MessageCircle size={15} /></span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">{L(`打开与 ${friendPeerName} 的对话`, `Open chat with ${friendPeerName}`)}</span>
                </span>
              </button>
              <div className="m-bs-div" />
            </>
          )}
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onTogglePin(topic)}>
            <span className="m-bs-row-ico">{topic.pinned ? <PinOff size={15} /> : <Pin size={15} />}</span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{topic.pinned ? L("取消置顶", "Unpin topic") : L("置顶话题", "Pin to top")}</span>
            </span>
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleRead(topic)}>
            <span className="m-bs-row-ico">{topic.unreadCount > 0 ? <MailOpen size={15} /> : <Mail size={15} />}</span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{topic.unreadCount > 0 ? L("标为已读", "Mark as read") : L("标为未读", "Mark as unread")}</span>
            </span>
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleMute(topic)}>
            <span className="m-bs-row-ico">{topic.muted ? <Bell size={15} /> : <BellOff size={15} />}</span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{topic.muted ? L("取消消息免打扰", "Unmute notifications") : L("消息免打扰", "Mute notifications")}</span>
            </span>
          </button>
          <div className="m-bs-div" />
          <button type="button" className="m-bs-row" disabled={busy} onClick={() => onArchive(topic)}>
            <span className="m-bs-row-ico is-danger"><Archive size={15} /></span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("归档话题", "Archive topic")}</span>
            </span>
          </button>
        </div>
      )}
    </MobileBottomSheet>
  );
}
