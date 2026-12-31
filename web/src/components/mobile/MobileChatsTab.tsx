import { isHiddenSubtopic } from "../../lib/topicFilter";
import { useHarmonyDismiss } from "../../lib/harmonyBridge";
import {
  BellOff,
  Folder,
  Infinity as InfinityIcon,
  Pin,
  Plus,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isFriendThreadTopic,
  isFriendTopic,
  isSocialChatTopic,
  type Agent,
  type FriendView,
  type MessageSearchHit,
  type Project,
  type Topic,
} from "../../lib/api";
import type { RelayHostState } from "../../lib/relayClient";
import { stripFriendTitlePrefix } from "../../lib/sidebarCatGroups";
import { splitPinnedTopics } from "../../lib/sidebarView";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { FriendThreadAvatar } from "../../ui/HumanAvatar";
import { SearchField } from "../../ui/SearchField";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { MobileHostPill, MobileOfflineBanner, MobileUnpairedEmpty } from "./MobileTabChrome";
import { topicStatusClass, type TopicQuickFilter } from "./mobileTypes";

export interface MobileChatsTabProps {
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  activeHost: RelayHostState | undefined;
  topicPendingCounts: ReadonlyMap<string, number>;
  activeTopic: Topic | undefined;
  topics: Topic[];
  projects: Project[];
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  hostConnecting: boolean;
  hostDataLoading?: boolean;
  hostConfirmedOffline: boolean;
  hostLoadError: string;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string, focusMessageId?: string, focusTargetSeq?: number) => void;
  onOpenNewTopic: () => void;
  onOpenDevices: () => void;
  onRetryConnection: () => void;
  pendingShare?: { id: number; text: string; files: File[] } | null;
  onClearPendingShare?: () => void;
}

const GENERAL_PROJECT_ID = "__general__";

function filterTopicsBySelection(
  topics: Topic[],
  query: string,
  quickFilter: TopicQuickFilter,
  projectFilter: string,
  pending: ReadonlyMap<string, number>,
): Topic[] {
  const q = query.trim().toLowerCase();
  let list = topics.filter((t) => !t.archived && (q || !isHiddenSubtopic(t, pending)));
  if (q) {
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.statusNote ?? "").toLowerCase().includes(q) ||
        (t.needsReplyNote ?? "").toLowerCase().includes(q) ||
        t.projects.some((p) => p.name.toLowerCase().includes(q)),
    );
  }
  // Friend 1v1 chats and cat groups live in the dedicated mobile Friends bottom tab.
  list = list.filter((t) => !isSocialChatTopic(t));
  if (projectFilter === GENERAL_PROJECT_ID) {
    list = list.filter((t) => t.projects.length === 0 && !isSocialChatTopic(t));
  } else if (projectFilter) {
    list = list.filter((t) => t.projects.some((p) => p.id === projectFilter));
  }
  if (quickFilter === "active") list = list.filter((t) => t.status === "working");
  else if (quickFilter === "unread") list = list.filter((t) => t.unreadCount > 0);
  else if (quickFilter === "needs_reply") {
    list = list.filter((t) => t.status === "needs_reply" || t.status === "error");
  } else if (quickFilter === "pinned") list = list.filter((t) => t.pinned);
  return list;
}

function ChatTopicRow({
  topic: t,
  index,
  isSelected,
  agentById,
  friendsByDeviceId,
  L,
  onSelectTopic,
}: {
  topic: Topic;
  index: number;
  isSelected: boolean;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
}) {
  const topicLead = t.leadAgentId ? agentById.get(t.leadAgentId) : undefined;
  const primaryProj = t.projects[0];
  const isFriendThread = isFriendThreadTopic(t);
  const subText = primaryProj
    ? `${primaryProj.name}${t.needsReplyNote || t.statusNote ? ` · ${t.needsReplyNote || t.statusNote}` : ""}`
    : t.needsReplyNote ||
      t.statusNote ||
      (isSocialChatTopic(t)
        ? L("好友与群聊", "Friends & Groups")
        : L("纯讨论", "General"));

  return (
    <div>
      {index > 0 && <div className="m-bs-div" />}
      <button
        type="button"
        className={`m-bs-row${isSelected ? " is-selected" : ""}${!t.muted && t.unreadCount > 0 ? " is-unread" : ""}`}
        onClick={() => onSelectTopic(t.id)}
      >
        {topicLead ? (
          <AgentAvatar agent={topicLead} size={AVATAR_SIZE.control} />
        ) : (
          <span className="m-bs-row-dotwrap">
            {t.status === "working" ? (
              <WorkingIndicator size={13} />
            ) : (
              <span className={`m-dot ${topicStatusClass(t.status)}`} />
            )}
          </span>
        )}
        <span className="m-bs-row-main">
          <span className="m-bs-row-title-line">
            {t.pinned && <Pin size={11} className="m-topic-pin-ico" />}
            {isFriendThread && (
              <FriendThreadAvatar
                topic={t}
                friendsByDeviceId={friendsByDeviceId}
                className="m-topic-friend"
              />
            )}
            <span className="m-bs-row-title">
              {isFriendTopic(t) ? stripFriendTitlePrefix(getTopicDisplayTitle(t.title, L)) : getTopicDisplayTitle(t.title, L)}
            </span>
            {t.muted && <BellOff size={11.5} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
            {t.endlessMode && <InfinityIcon size={12} className="m-topic-endless-ico" />}
          </span>
          <span className={`m-bs-row-sub${t.status === "error" ? " is-err" : ""}`}>{subText}</span>
        </span>
        {t.unreadCount > 0 ? (
          <span
            className={t.muted ? "muted-unread-dot" : "m-topic-unread"}
            aria-label={t.muted ? L(`${t.unreadCount} 条未读消息（已免打扰）`, `${t.unreadCount} unread (muted)`) : undefined}
          >
            {t.muted ? null : t.unreadCount}
          </span>
        ) : t.status === "working" ? (
          <WorkingIndicator size={12} />
        ) : (
          <span className={`m-dot ${topicStatusClass(t.status)}`} />
        )}
      </button>
    </div>
  );
}

function ChatTopicSection({
  title,
  topics,
  activeTopicId,
  agentById,
  friendsByDeviceId,
  L,
  onSelectTopic,
}: {
  title?: string;
  topics: Topic[];
  activeTopicId: string | undefined;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
}) {
  if (topics.length === 0) return null;

  return (
    <>
      {title && (
        <div className="m-bs-sec">
          <span>{title}</span>
          <span>{topics.length}</span>
        </div>
      )}
      <div className="m-bs-group">
        {topics.map((t, idx) => (
          <ChatTopicRow
            key={t.id}
            topic={t}
            index={idx}
            isSelected={t.id === activeTopicId}
            agentById={agentById}
            friendsByDeviceId={friendsByDeviceId}
            L={L}
            onSelectTopic={onSelectTopic}
          />
        ))}
      </div>
    </>
  );
}

function MessageSearchHitsSection({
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
      <div className="m-bs-sec">
        <span>{L("匹配聊天内容", "Matching messages")}</span>
        <span>{searching ? L("搜索中…", "Searching…") : hits.length}</span>
      </div>
      {hits.length > 0 ? (
        <div className="m-bs-group">
          {hits.map((hit, idx) => {
            const ag = hit.agentId ? agentById.get(hit.agentId) : undefined;
            return (
              <div key={`${hit.topicId}:${hit.messageId}`}>
                {idx > 0 && <div className="m-bs-div" />}
                <button
                  type="button"
                  className="m-bs-row m-search-hit-row"
                  onClick={() => onSelectHit(hit.topicId, hit.messageId, hit.seq)}
                >
                  {ag ? (
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                  ) : (
                    <span className="m-bs-row-dotwrap">
                      <Search size={12} />
                    </span>
                  )}
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title-line">
                      <span className="m-bs-row-title">
                        {getTopicDisplayTitle(hit.topicTitle, L)}
                      </span>
                    </span>
                    <span className="m-search-hit-snippet">{hit.snippet}</span>
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      ) : !searching ? (
        <div className="m-bs-empty">{L("没有匹配的聊天记录", "No matching messages")}</div>
      ) : null}
    </>
  );
}

function MobileChatsFilterBar({
  quickFilter,
  projectFilter,
  projects,
  L,
  onSelectQuick,
  onSelectProject,
}: {
  quickFilter: TopicQuickFilter;
  projectFilter: string;
  projects: Project[];
  L: (zh: string, en: string) => string;
  onSelectQuick: (f: TopicQuickFilter) => void;
  onSelectProject: (projectId: string) => void;
}) {
  const quickFilters: { id: TopicQuickFilter; label: string }[] = [
    { id: "all", label: L("全部", "All") },
    { id: "active", label: L("干活中", "Working") },
    { id: "needs_reply", label: L("待处理", "Attention") },
    { id: "unread", label: L("未读", "Unread") },
    { id: "pinned", label: L("置顶", "Pinned") },
  ];
  return (
    <div className="m-filter-pills no-scrollbar">
      {quickFilters.map((f) => (
        <button
          key={f.id}
          type="button"
          className={`m-filter-pill${!projectFilter && quickFilter === f.id ? " is-active" : ""}`}
          onClick={() => onSelectQuick(f.id)}
        >
          {f.label}
        </button>
      ))}
      {projects.map((p) => (
        <button
          key={p.id}
          type="button"
          className={`m-filter-pill${projectFilter === p.id ? " is-active" : ""}`}
          onClick={() => onSelectProject(projectFilter === p.id ? "" : p.id)}
        >
          <Folder size={12} />
          <span>{p.name}</span>
        </button>
      ))}
      {projects.length > 0 && (
        <button
          type="button"
          className={`m-filter-pill${projectFilter === GENERAL_PROJECT_ID ? " is-active" : ""}`}
          onClick={() =>
            onSelectProject(projectFilter === GENERAL_PROJECT_ID ? "" : GENERAL_PROJECT_ID)
          }
        >
          {L("纯讨论", "General")}
        </button>
      )}
    </div>
  );
}

function MobileChatsListBody({
  trimmedQuery,
  filteredTopics,
  pinnedTopics,
  regularTopics,
  msgHits,
  searching,
  hostConnecting,
  hostDataLoading,
  activeTopicId,
  agentById,
  friendsByDeviceId,
  L,
  onSelectTopic,
}: {
  trimmedQuery: string;
  filteredTopics: Topic[];
  pinnedTopics: Topic[];
  regularTopics: Topic[];
  msgHits: MessageSearchHit[];
  searching: boolean;
  hostConnecting: boolean;
  hostDataLoading?: boolean;
  activeTopicId: string | undefined;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string, focusMessageId?: string, focusTargetSeq?: number) => void;
}) {
  if (trimmedQuery) {
    return (
      <>
        <ChatTopicSection
          title={L("匹配话题", "Matching topics")}
          topics={filteredTopics}
          activeTopicId={activeTopicId}
          agentById={agentById}
          friendsByDeviceId={friendsByDeviceId}
          L={L}
          onSelectTopic={(tid) => onSelectTopic(tid)}
        />
        <MessageSearchHitsSection
          hits={msgHits}
          searching={searching}
          agentById={agentById}
          L={L}
          onSelectHit={(tid, mid, seq) => onSelectTopic(tid, mid, seq)}
        />
      </>
    );
  }
  if (hostDataLoading) {
    return (
      <div className="m-bs-empty">
        {hostConnecting ? L("正在连接电脑…", "Connecting…") : L("正在加载话题…", "Loading topics…")}
      </div>
    );
  }
  if (filteredTopics.length === 0) {
    return (
      <div className="m-bs-empty">
        {L("当前筛选下暂无话题", "No topics match this filter")}
      </div>
    );
  }
  return (
    <>
      <ChatTopicSection
        title={L("置顶", "Pinned")}
        topics={pinnedTopics}
        activeTopicId={activeTopicId}
        agentById={agentById}
        friendsByDeviceId={friendsByDeviceId}
        L={L}
        onSelectTopic={(tid) => onSelectTopic(tid)}
      />
      <ChatTopicSection
        title={pinnedTopics.length > 0 ? L("话题", "Topics") : undefined}
        topics={regularTopics}
        activeTopicId={activeTopicId}
        agentById={agentById}
        friendsByDeviceId={friendsByDeviceId}
        L={L}
        onSelectTopic={(tid) => onSelectTopic(tid)}
      />
    </>
  );
}

export function MobileChatsTab({
  searchQuery,
  setSearchQuery,
  topicPendingCounts,
  activeHost,
  activeTopic,
  topics,
  projects,
  agentById,
  friendsByDeviceId,
  hostConnecting,
  hostDataLoading,
  hostConfirmedOffline,
  hostLoadError,
  L,
  onSelectTopic,
  onOpenNewTopic,
  onOpenDevices,
  onRetryConnection,
  pendingShare,
  onClearPendingShare,
}: MobileChatsTabProps) {
  const searchInput = useRef<HTMLInputElement>(null);
  useHarmonyDismiss(Boolean(searchQuery), () => {
    searchInput.current?.blur();
    setSearchQuery("");
  });
  const [quickFilter, setQuickFilter] = useState<TopicQuickFilter>("all");
  const [projectFilter, setProjectFilter] = useState("");
  const [msgHits, setMsgHits] = useState<MessageSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const searchSeqRef = useRef(0);

  const trimmedQuery = searchQuery.trim();

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    if (!trimmedQuery || !activeHost?.online) {
      setMsgHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api
        .search({ q: trimmedQuery, archived: "exclude", limit: 30 })
        .then((res) => {
          if (searchSeqRef.current === seq) setMsgHits(res.messages ?? []);
        })
        .catch(() => {
          if (searchSeqRef.current === seq) setMsgHits([]);
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setSearching(false);
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery, activeHost?.deviceId, activeHost?.online]);

  const filteredTopics = useMemo(
    () => filterTopicsBySelection(topics, trimmedQuery, quickFilter, projectFilter, topicPendingCounts),
    [topics, trimmedQuery, quickFilter, projectFilter, topicPendingCounts],
  );
  const { pinnedItems: pinnedTopics, regularItems: regularTopics } = useMemo(
    () => splitPinnedTopics(filteredTopics, "activity"),
    [filteredTopics],
  );

  return (
    <div className="m-tab-page">
      <header className="m-page-header">
        <h1 className="m-page-title">{L("对话", "Chats")}</h1>
        <div className="m-page-header-actions">
          <MobileHostPill
            activeHost={activeHost}
            hostConnecting={hostConnecting}
            L={L}
            onOpenDevices={onOpenDevices}
          />
          {activeHost && (
            <button
              type="button"
              className="m-hdr-icon-btn"
              onClick={onOpenNewTopic}
              aria-label={L("新建话题", "New topic")}
              title={L("新建话题", "New topic")}
            >
              <Plus size={18} />
            </button>
          )}
        </div>
      </header>

      {!activeHost ? (
        <MobileUnpairedEmpty
          description={L(
            "扫描电脑端设置里的远程互联二维码，端到端加密访问全部话题与工作台。",
            "Scan the QR code in desktop Settings to access topics and workbench end-to-end encrypted.",
          )}
          L={L}
          onOpenDevices={onOpenDevices}
        />
      ) : (
        <>
          <div className="m-search-bar-wrap">
            <SearchField
              inputRef={searchInput}
              value={searchQuery}
              onChange={setSearchQuery}
              variant="card"
              size="lg"
              fullWidth
              placeholder={L("搜索话题、项目或聊天内容…", "Search topics, projects, or messages…")}
              ariaLabel={L("全局搜索对话", "Search conversations")}
            />
          </div>

          {!trimmedQuery && (
            <MobileChatsFilterBar
              quickFilter={quickFilter}
              projectFilter={projectFilter}
              projects={projects}
              L={L}
              onSelectQuick={(f) => {
                setProjectFilter("");
                setQuickFilter(f);
              }}
              onSelectProject={(pid) => {
                setProjectFilter(pid);
                setQuickFilter("all");
              }}
            />
          )}

          <MobileOfflineBanner
            activeHost={activeHost}
            hostConfirmedOffline={hostConfirmedOffline}
            hostLoadError={hostLoadError}
            L={L}
            onRetryConnection={onRetryConnection}
          />

          {pendingShare && (
            <div className="m-conn-bar">
              <span className="m-dot is-on" />
              <span className="m-conn-bar-txt">
                {pendingShare.files.length > 0
                  ? L(
                      `待填入分享（${pendingShare.files.length} 个附件）· 点下方任意话题带入`,
                      `Shared (${pendingShare.files.length} files) · tap any topic to insert`,
                    )
                  : L(
                      "待填入分享文字 · 点下方任意话题带入",
                      "Shared text ready · tap any topic to insert",
                    )}
              </span>
              {onClearPendingShare && (
                <button type="button" className="m-conn-bar-btn" onClick={onClearPendingShare}>
                  <span>{L("取消", "Cancel")}</span>
                </button>
              )}
            </div>
          )}

          <div className="m-page-scroll">
            {(hostConfirmedOffline || hostLoadError) && topics.length === 0 ? (
              <div className="m-bs-empty">
                {L("暂时无法获取话题，请检查电脑连接", "Topics unavailable. Check the computer connection.")}
              </div>
            ) : <MobileChatsListBody
              trimmedQuery={trimmedQuery}
              filteredTopics={filteredTopics}
              pinnedTopics={pinnedTopics}
              regularTopics={regularTopics}
              msgHits={msgHits}
              searching={searching}
              hostConnecting={hostConnecting}
              hostDataLoading={hostDataLoading}
              activeTopicId={activeTopic?.id}
              agentById={agentById}
              friendsByDeviceId={friendsByDeviceId}
              L={L}
              onSelectTopic={onSelectTopic}
            />}
          </div>
        </>
      )}
    </div>
  );
}
