import { isHiddenSubtopic } from "../../lib/topicFilter";
import { buildSidebarTreeRows, collectAttachedHiddenSubtopicIds, indexHiddenSubtopics, type HiddenSubtopicIndex } from "../../lib/topicTree";
import { useMobileDismiss } from "../../lib/mobileBack";
import {
  BellOff,
  ChevronDown,
  ChevronRight,
  Folder,
  Infinity as InfinityIcon,
  MessageSquare,
  Pin,
  Plus,
  Search,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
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

export interface MobileChatsView {
  query?: string;
  quick?: TopicQuickFilter;
  project?: string;
  expanded?: Record<string, boolean>;
}

export interface MobileChatsTabProps {
  view: MobileChatsView;
  onChangeView: (view: MobileChatsView) => void;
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
): Topic[] {
  const q = query.trim().toLowerCase();
  let list = topics.filter((t) => !t.archived);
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
  else if (quickFilter === "subtopics") list = list.filter((t) => t.isSubtopic);
  return list;
}

interface ChatTree {
  parents: ReadonlyMap<string, string>;
  hidden: HiddenSubtopicIndex;
  expanded: Record<string, boolean>;
  toggle: (id: string) => void;
}

function resolveTopicRowAgent(t: Topic, agentById: Map<string, Agent>): Agent | undefined {
  const ids = [
    t.leadAgentId,
    ...(t.activeAgentIds ?? []),
    ...(t.preferredAgentIds ?? []),
    ...(t.participantAgentIds ?? []),
  ];
  for (const id of ids) {
    const agent = id ? agentById.get(id) : undefined;
    if (agent) return agent;
  }
  return undefined;
}

function ChatTopicRow({
  topic: t,
  tree,
  depth,
  isSelected,
  agentById,
  friendsByDeviceId,
  L,
  onSelectTopic,
}: {
  topic: Topic;
  tree: ChatTree;
  depth: number;
  isSelected: boolean;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
}) {
  const parentTitle = t.isSubtopic && !depth ? tree.parents.get(t.sourceTopicId ?? "") : undefined;
  const count = tree.hidden.get(t.id)?.length ?? 0;
  const open = Boolean(tree.expanded[t.id]);
  const primaryProj = t.projects[0];
  const isFriendThread = isFriendThreadTopic(t);
  const rowAgent = isFriendThread ? undefined : resolveTopicRowAgent(t, agentById);
  const subText = primaryProj
    ? `${primaryProj.name}${t.needsReplyNote || t.statusNote ? ` · ${t.needsReplyNote || t.statusNote}` : ""}`
    : t.needsReplyNote ||
      t.statusNote ||
      (isSocialChatTopic(t)
        ? L("好友与群聊", "Friends & Groups")
        : L("纯讨论", "General"));

  return (
    <div className={`m-chat-branch${isSelected ? " is-selected" : ""}`} style={{ paddingInlineStart: depth * 16 }}>
      <button
        type="button"
        className={`m-bs-row${!t.muted && t.unreadCount > 0 ? " is-unread" : ""}`}
        onClick={() => onSelectTopic(t.id)}
      >
        {isFriendThread ? (
          <FriendThreadAvatar
            topic={t}
            friendsByDeviceId={friendsByDeviceId}
            size={AVATAR_SIZE.control}
            className="m-topic-friend"
          />
        ) : rowAgent ? (
          <AgentAvatar agent={rowAgent} size={AVATAR_SIZE.control} />
        ) : (
          <span className="m-topic-avatar-empty" aria-hidden="true">
            <MessageSquare size={11.5} />
          </span>
        )}
        <span className="m-bs-row-main">
          <span className="m-bs-row-title-line">
            {t.pinned && <Pin size={11} className="m-topic-pin-ico" />}
            <span className="m-bs-row-title">
              {isFriendTopic(t) ? stripFriendTitlePrefix(getTopicDisplayTitle(t.title, L)) : getTopicDisplayTitle(t.title, L)}
            </span>
            {t.muted && <BellOff size={11.5} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
            {t.endlessMode && <InfinityIcon size={12} className="m-topic-endless-ico" />}
          </span>
          <span className={`m-bs-row-sub${t.status === "error" ? " is-err" : ""}`}>
            {t.isSubtopic && L("子话题 · ", "Subtopic · ")}
            {parentTitle && !t.needsReplyNote && !t.statusNote ? parentTitle : subText}
          </span>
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
        ) : t.status === "needs_reply" || t.status === "error" ? (
          <span className={`m-dot ${topicStatusClass(t.status)}`} />
        ) : null}
      </button>
      {count > 0 && (
        <button type="button" className="m-chat-children" aria-expanded={open}
          aria-label={open
            ? L(`收起「${t.title}」的子话题`, `Collapse subtopics of ${t.title}`)
            : L(`展开「${t.title}」的子话题`, `Expand subtopics of ${t.title}`)}
          onClick={() => tree.toggle(t.id)}
        >
          {L("子话题", "Subtopics")} {count}
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      )}
    </div>
  );
}

function ChatTopicSection({
  title,
  topics,
  tree,
  activeTopicId,
  agentById,
  friendsByDeviceId,
  L,
  onSelectTopic,
}: {
  title?: string;
  topics: Topic[];
  tree: ChatTree;
  activeTopicId: string | undefined;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
}) {
  if (topics.length === 0) return null;
  const rows = tree.hidden.size ? buildSidebarTreeRows(topics, {}, activeTopicId, {
    flatRoots: true, hiddenSubtopics: tree.hidden,
    defaultCollapsedHidden: true, expandedHiddenParentIds: tree.expanded,
  }).rows : topics.map(topic => ({ topic, visualDepth: 0 }));

  return (
    <>
      {title && (
        <div className="m-bs-sec">
          <span>{title}</span>
          <span>{topics.length}</span>
        </div>
      )}
      <div className="m-bs-group">
        {rows.map(({ topic, visualDepth }, idx) => (
          <Fragment key={topic.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <ChatTopicRow
              topic={topic}
              tree={tree}
              depth={visualDepth}
              isSelected={topic.id === activeTopicId}
              agentById={agentById}
              friendsByDeviceId={friendsByDeviceId}
              L={L}
              onSelectTopic={onSelectTopic}
            />
          </Fragment>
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
    { id: "subtopics", label: L("子话题", "Subtopics") },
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
  tree,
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
  tree: ChatTree;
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
          tree={tree}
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
        tree={tree}
        activeTopicId={activeTopicId}
        agentById={agentById}
        friendsByDeviceId={friendsByDeviceId}
        L={L}
        onSelectTopic={(tid) => onSelectTopic(tid)}
      />
      <ChatTopicSection
        title={pinnedTopics.length > 0 ? L("话题", "Topics") : undefined}
        topics={regularTopics}
        tree={tree}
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
  view,
  onChangeView,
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
  const { query: searchQuery = "", quick: quickFilter = "all", project: projectFilter = "", expanded = {} } = view;
  const setSearchQuery = (query: string) => onChangeView({ ...view, query });
  useMobileDismiss(Boolean(searchQuery), () => {
    searchInput.current?.blur();
    setSearchQuery("");
  });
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

  const { filteredTopics, pinnedItems, regularItems, hidden, parents } = useMemo(() => {
    const filteredTopics = filterTopicsBySelection(topics, trimmedQuery, quickFilter, projectFilter);
    const parents = new Map(topics.filter(t => !t.archived && !isSocialChatTopic(t)).map(t => [t.id, getTopicDisplayTitle(t.title, L)]));
    // Filters are flat. Only fold children reachable from a visible parent in All.
    const group = !trimmedQuery && quickFilter === "all" && !projectFilter;
    const candidates = group ? filteredTopics.filter(t => isHiddenSubtopic(t, topicPendingCounts)) : [];
    const attached = collectAttachedHiddenSubtopicIds(
      filteredTopics.filter(t => !isHiddenSubtopic(t, topicPendingCounts)), candidates,
    );
    const hidden = indexHiddenSubtopics(candidates.filter(t => attached.has(t.id)));
    return { filteredTopics, parents, hidden, ...splitPinnedTopics(filteredTopics.filter(t => !attached.has(t.id))) };
  }, [topics, trimmedQuery, quickFilter, projectFilter, topicPendingCounts, L]);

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
              onSelectQuick={quick => onChangeView({ expanded, quick })}
              onSelectProject={project => onChangeView({ expanded, project })}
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
              pinnedTopics={pinnedItems}
              regularTopics={regularItems}
              tree={{ parents, hidden, expanded, toggle: id => onChangeView({
                ...view, expanded: { ...expanded, [id]: !expanded[id] },
              }) }}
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
