import {
  BellOff,
  ChevronDown,
  ChevronLeft,
  CirclePlus,
  CornerDownRight,
  Infinity as InfinityIcon,
  MessageSquare,
  Pin,
  Plus,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isFriendThreadTopic,
  isFriendTopic,
  isSocialChatTopic,
  type Agent,
  type FriendView,
  type Locale,
  type MessageSearchHit,
  type Project,
  type Topic,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { resolveFriendThreadPeer } from "../../lib/friendPrivacy";
import { useMobileDismiss } from "../../lib/mobileBack";
import { formatWeChatTime } from "../../lib/mobileFriends";
import type { RelayHostState } from "../../lib/relayClient";
import { stripFriendTitlePrefix } from "../../lib/sidebarCatGroups";
import { splitPinnedTopics } from "../../lib/sidebarView";
import { isHiddenSubtopic, mergeTopicListByRead, upsertActiveTopic } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import {
  buildSidebarTreeRows,
  collectAttachedHiddenSubtopicIds,
  indexHiddenSubtopics,
  type HiddenSubtopicIndex,
  type SidebarTreeRow,
} from "../../lib/topicTree";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { FriendThreadAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import {
  GENERAL_PROJECT_ID,
  MessageSearchHitsSection,
  MobileProjectsDirectory,
  MobileTopicActionSheet,
  type MobileChatsDrill,
} from "./MobileChatsSubViews";
import { MobileOfflineBanner, MobileUnpairedEmpty } from "./MobileTabChrome";
import { MobileWxHeader, MobileWxScrollSearch, useLongPress } from "./MobileWeChatChrome";
import { topicStatusClass, type TopicQuickFilter } from "./mobileTypes";

export type MobileChatsSubTab = "all" | "projects";

export interface MobileChatsView {
  tab?: MobileChatsSubTab;
  drill?: MobileChatsDrill | null;
  searchOpen?: boolean;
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
  onOpenFriendChat?: (deviceId: string) => Promise<boolean> | void;
  openingFriendDeviceId?: string | null;
  onTopicsChange?: React.Dispatch<React.SetStateAction<Topic[]>>;
  onOpenNewTopic: () => void;
  onOpenDevices: () => void;
  onRetryConnection: () => void;
  showToast?: (msg: string) => void;
  pendingShare?: { id: number; text: string; files: File[] } | null;
  onClearPendingShare?: () => void;
}

interface ChatTree {
  parents: ReadonlyMap<string, string>;
  hidden: HiddenSubtopicIndex;
  defaultCollapsed: boolean;
  expanded: Record<string, boolean>;
  toggle: (id: string) => void;
}

function filterTopicsBySelection(topics: Topic[], query: string, quick: TopicQuickFilter, proj: string): Topic[] {
  const q = query.trim().toLowerCase();
  let list = topics.filter((t) => !t.archived);
  if (q) {
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.statusNote ?? "").toLowerCase().includes(q) ||
        (t.needsReplyNote ?? "").toLowerCase().includes(q) ||
        (t.lastMessagePreview ?? "").toLowerCase().includes(q) ||
        t.projects.some((p) => p.name.toLowerCase().includes(q)),
    );
  }
  list = list.filter((t) => !isSocialChatTopic(t));
  if (proj === GENERAL_PROJECT_ID) list = list.filter((t) => t.projects.length === 0);
  else if (proj) list = list.filter((t) => t.projects.some((p) => p.id === proj));
  if (quick === "active") list = list.filter((t) => t.status === "working");
  else if (quick === "unread") list = list.filter((t) => t.unreadCount > 0);
  else if (quick === "needs_reply") list = list.filter((t) => t.status === "needs_reply" || t.status === "error");
  else if (quick === "pinned") list = list.filter((t) => t.pinned);
  else if (quick === "subtopics") list = list.filter((t) => t.isSubtopic);
  return list;
}

function resolveTopicRowAgent(t: Topic, agentById: Map<string, Agent>): Agent | undefined {
  for (const id of [t.leadAgentId, ...(t.activeAgentIds ?? []), ...(t.preferredAgentIds ?? []), ...(t.participantAgentIds ?? [])]) {
    const agent = id ? agentById.get(id) : undefined;
    if (agent) return agent;
  }
  return undefined;
}

function formatTopicSubtitle(
  t: Topic,
  agentById: Map<string, Agent>,
  parentTitle: string | undefined,
  hideProject: boolean,
  L: (zh: string, en: string) => string,
): { projectPrefix: string; body: string } {
  const projectPrefix = parentTitle ? `↳ ${parentTitle}` : !hideProject ? t.projects[0]?.name ?? "" : "";
  const preview = (t.lastMessagePreview ?? "").trim();
  const rawSender = (t.lastMessageSender ?? "").trim();
  const senderAgent = rawSender ? agentById.get(rawSender) : undefined;
  const senderLabel = senderAgent ? senderAgent.displayName || senderAgent.name : rawSender;
  const note = (t.needsReplyNote || t.statusNote || "").trim();
  if (t.status === "error" && note) return { projectPrefix, body: note };
  if (preview) {
    const sep = L("：", ": ");
    return { projectPrefix, body: senderLabel ? `${senderLabel}${sep}${preview}` : preview };
  }
  if (note) return { projectPrefix, body: note };
  if (!parentTitle && hideProject && t.projects.length) return { projectPrefix: "", body: "" };
  if (projectPrefix) return { projectPrefix: "", body: projectPrefix };
  return { projectPrefix: "", body: isSocialChatTopic(t) ? L("好友与群聊", "Friends & Groups") : L("纯讨论", "General") };
}

function ChatTopicRow({
  row,
  tree,
  isSelected,
  hideProject,
  agentById,
  friendsByDeviceId,
  resolvedLocale,
  L,
  onSelectTopic,
  onOpenActions,
}: {
  row: SidebarTreeRow;
  tree: ChatTree;
  isSelected: boolean;
  hideProject?: boolean;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
  onOpenActions?: (topic: Topic) => void;
}) {
  const { topic: t, visualDepth: depth, descendantCount: count, descendantWorking, descendantWorkingCount, collapsed } = row;
  const lp = useLongPress(onOpenActions);
  const parentTitle = t.isSubtopic && !depth ? tree.parents.get(t.sourceTopicId ?? "") : undefined;
  const label = descendantWorking ? `${descendantWorkingCount}/${count}` : count;
  const isFriendThread = isFriendThreadTopic(t);
  const rowAgent = isFriendThread ? undefined : resolveTopicRowAgent(t, agentById);
  const timeLabel = formatWeChatTime(t.lastActivityAt || t.updatedAt, resolvedLocale);
  const { projectPrefix, body } = formatTopicSubtitle(t, agentById, parentTitle, Boolean(hideProject), L);
  const workingAgent = t.status === "working" ? (t.activeAgentIds?.[0] ? agentById.get(t.activeAgentIds[0]) : rowAgent) : undefined;
  const workingLabel = workingAgent ? workingAgent.displayName || workingAgent.name : "";
  const unreadHighlight = !t.muted && (t.unreadCount > 0 || t.status === "needs_reply");

  const handleActivate = () => {
    if (lp.consume()) return;
    onSelectTopic(t.id);
  };

  return (
    <div
      className={`m-wx-row-wrap${t.pinned ? " is-pinned" : ""}${isSelected ? " is-selected" : ""}${unreadHighlight ? " is-unread" : ""}`}
      style={depth > 0 ? { paddingInlineStart: depth * 18 } : undefined}
    >
      <button
        type="button"
        className="m-wx-row"
        onClick={handleActivate}
        onContextMenu={(e) => { if (onOpenActions) { e.preventDefault(); onOpenActions(t); } }}
        onTouchStart={() => lp.start(t)}
        onTouchEnd={lp.clear}
        onTouchMove={lp.clear}
        onTouchCancel={lp.clear}
      >
        {isFriendThread ? (
          <FriendThreadAvatar topic={t} friendsByDeviceId={friendsByDeviceId} size={AVATAR_SIZE.hero} className="m-topic-friend" />
        ) : rowAgent ? (
          <AgentAvatar agent={rowAgent} size={AVATAR_SIZE.hero} showHarnessCorner={false} />
        ) : (
          <span className="m-topic-avatar-empty" aria-hidden="true"><MessageSquare size={18} strokeWidth={1.8} /></span>
        )}
        <span className="m-wx-row-body">
          <span className="m-wx-row-top">
            <span className="m-wx-row-name-wrap">
              {t.pinned && <Pin size={11.5} className="m-wx-pin-ico" />}
              <span className="m-wx-row-name">
                {isFriendTopic(t) ? stripFriendTitlePrefix(getTopicDisplayTitle(t.title, L)) : getTopicDisplayTitle(t.title, L)}
              </span>
              {t.endlessMode && <InfinityIcon size={12.5} className="m-topic-endless-ico" />}
              {t.muted && <BellOff size={11.5} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
            </span>
            {timeLabel && <span className="m-wx-time">{timeLabel}</span>}
          </span>
          <span className="m-wx-row-bottom">
            <span className="m-wx-row-sub">
              {t.status === "error" && <span className="m-wx-sub-tag is-err">{L("[出错]", "[Error]")}</span>}
              {t.status === "needs_reply" && <span className="m-wx-sub-tag is-attn">{L("[等你回复]", "[Reply]")}</span>}
              {t.status === "working" && (
                <span className="m-wx-sub-tag is-work">
                  {workingLabel ? L(`[${workingLabel} 干活中]`, `[${workingLabel} working]`) : L("[干活中]", "[Working]")}
                </span>
              )}
              {t.status === "idle" && descendantWorking && (
                <span className="m-wx-sub-tag is-work">
                  {L(`[${descendantWorkingCount} 个子会话干活中]`, `[${descendantWorkingCount} subtopics working]`)}
                </span>
              )}
              {projectPrefix && (<><span className="m-wx-sub-proj">{projectPrefix}</span>{" · "}</>)}
              <span>{body}</span>
            </span>
            <span className="m-wx-tail">
              {t.unreadCount > 0 ? (
                <span
                  className={t.muted ? "muted-unread-dot" : `m-wx-badge${t.status === "error" ? " is-error" : t.status === "needs_reply" ? " is-attention" : ""}`}
                  aria-label={t.muted ? L(`${t.unreadCount} 条未读消息（已免打扰）`, `${t.unreadCount} unread (muted)`) : undefined}
                >
                  {t.muted ? null : t.unreadCount > 99 ? "99+" : t.unreadCount}
                </span>
              ) : t.status === "working" && !descendantWorking ? (
                <WorkingIndicator size={12} />
              ) : t.status === "needs_reply" || t.status === "error" ? (
                <span className={`m-dot ${topicStatusClass(t.status)}`} />
              ) : null}
              {count > 0 && <span aria-hidden="true" className="m-wx-chip-space" data-count={label} />}
            </span>
          </span>
        </span>
      </button>
      {count > 0 && (
        <button
          type="button"
          className={`m-wx-sub-chip${descendantWorking ? " is-working" : ""}`}
          aria-expanded={!collapsed}
          aria-label={collapsed ? L(`展开「${t.title}」的子话题`, `Expand subtopics of ${t.title}`) : L(`收起「${t.title}」的子话题`, `Collapse subtopics of ${t.title}`)}
          onClick={() => tree.toggle(t.id)}
        >
          <span><CornerDownRight size={11} />{label}{!collapsed && <ChevronDown size={11} />}</span>
        </button>
      )}
    </div>
  );
}

function ChatTopicRows(props: {
  topics: Topic[];
  tree: ChatTree;
  activeTopicId: string | undefined;
  hideProject?: boolean;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
  onOpenActions?: (topic: Topic) => void;
}) {
  const [limits, setLimits] = useState<Record<string, number>>({});
  const { L } = props;
  const tree = {
    ...props.tree,
    toggle: (id: string) => {
      if (limits[id]) setLimits({ ...limits, [id]: 15 });
      props.tree.toggle(id);
    },
  };
  const { units } = buildSidebarTreeRows(props.topics, tree.defaultCollapsed ? {} : tree.expanded, props.activeTopicId, {
    flatRoots: true,
    hiddenSubtopics: tree.hidden,
    defaultCollapsedHidden: tree.defaultCollapsed,
    expandedHiddenParentIds: tree.expanded,
    prioritizeActiveChildren: true,
  });
  return units.map(({ key, rows }) => {
    const id = rows[0].topic.id;
    const limit = limits[id] ?? 15;
    const remaining = rows.length - 1 - limit;
    return (
      <Fragment key={key}>
        {rows.slice(0, limit + 1).map((row) => (
          <ChatTopicRow
            key={row.key}
            row={row}
            tree={tree}
            isSelected={row.topic.id === props.activeTopicId}
            hideProject={props.hideProject}
            agentById={props.agentById}
            friendsByDeviceId={props.friendsByDeviceId}
            resolvedLocale={props.resolvedLocale}
            L={L}
            onSelectTopic={props.onSelectTopic}
            onOpenActions={props.onOpenActions}
          />
        ))}
        {rows.length > 16 && (
          <div className="m-wx-more-row">
            {remaining > 0 && (
              <button type="button" onClick={() => setLimits({ ...limits, [id]: limit + 30 })}>
                {L(`展开更多（还有 ${remaining} 条）`, `Show more (${remaining} left)`)}
              </button>
            )}
            <button type="button" onClick={() => tree.toggle(id)}>{L("收起", "Collapse")}</button>
          </div>
        )}
      </Fragment>
    );
  });
}

function MobileChatsSearchPane({
  view,
  onChangeView,
  trimmedQuery,
  quickFilter,
  filteredTopics,
  orderedTopics,
  tree,
  msgHits,
  searching,
  activeTopicId,
  agentById,
  friendsByDeviceId,
  resolvedLocale,
  L,
  onSelectTopic,
  onOpenActions,
}: {
  view: MobileChatsView;
  onChangeView: (next: MobileChatsView) => void;
  trimmedQuery: string;
  quickFilter: TopicQuickFilter;
  filteredTopics: Topic[];
  orderedTopics: Topic[];
  tree: ChatTree;
  msgHits: MessageSearchHit[];
  searching: boolean;
  activeTopicId: string | undefined;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string, mid?: string, seq?: number) => void;
  onOpenActions?: (t: Topic) => void;
}) {
  const quickChips: [TopicQuickFilter, string][] = [
    ["active", L("干活中", "Working")],
    ["needs_reply", L("待处理", "Attention")],
    ["unread", L("未读", "Unread")],
    ["pinned", L("置顶", "Pinned")],
    ["subtopics", L("子话题", "Subtopics")],
  ];
  return (
    <div className="m-wx-stream">
      <div className="m-wx-search-quick">
        <div className="m-wx-search-quick-hd">{L("按状态快速筛选", "Quick status filters")}</div>
        <div className="m-wx-search-quick-grid">
          {quickChips.map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`m-wx-quick-chip${quickFilter === id ? " is-active" : ""}`}
              onClick={() => onChangeView({ ...view, searchOpen: true, quick: quickFilter === id ? "all" : id })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {(trimmedQuery || quickFilter !== "all") && (
        <>
          {filteredTopics.length > 0 ? (
            <>
              <div className="m-wx-sec-hd">
                <span>{L("匹配话题", "Matching topics")}</span>
                <span>{filteredTopics.length}</span>
              </div>
              <ChatTopicRows
                topics={orderedTopics}
                tree={tree}
                activeTopicId={activeTopicId}
                agentById={agentById}
                friendsByDeviceId={friendsByDeviceId}
                resolvedLocale={resolvedLocale}
                L={L}
                onSelectTopic={(tid) => onSelectTopic(tid)}
                onOpenActions={onOpenActions}
              />
            </>
          ) : (
            <div className="m-bs-empty">{L("当前筛选下暂无话题", "No topics match this filter")}</div>
          )}
          {trimmedQuery && (
            <MessageSearchHitsSection
              hits={msgHits}
              searching={searching}
              agentById={agentById}
              L={L}
              onSelectHit={(tid, mid, seq) => onSelectTopic(tid, mid, seq)}
            />
          )}
        </>
      )}
    </div>
  );
}

function useMobileTopicQuickActions({
  onTopicsChange,
  showToast,
  L,
}: {
  onTopicsChange?: React.Dispatch<React.SetStateAction<Topic[]>>;
  showToast?: (msg: string) => void;
  L: (zh: string, en: string) => string;
}) {
  const [actionTopic, setActionTopic] = useState<Topic | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); } catch (err) {
      showToast?.(err instanceof Error ? err.message : L("操作失败", "Action failed"));
    } finally { setBusy(false); }
  }, [busy, showToast, L]);

  return {
    actionTopic,
    busy,
    open: onTopicsChange ? (t: Topic) => setActionTopic(t) : undefined,
    close: () => setActionTopic(null),
    togglePin: (t: Topic) => void run(async () => {
      const updated = await api.updateTopic(t.id, { pinned: !t.pinned });
      onTopicsChange?.((prev) => upsertActiveTopic(prev, updated));
      setActionTopic(null);
      showToast?.(updated.pinned ? L("已置顶话题", "Topic pinned") : L("已取消置顶", "Topic unpinned"));
    }),
    toggleRead: (t: Topic) => void run(async () => {
      const updated = t.unreadCount > 0 ? await api.markTopicRead(t.id) : await api.markTopicUnread(t.id);
      onTopicsChange?.((prev) => mergeTopicListByRead(prev, updated));
      setActionTopic(null);
      showToast?.(t.unreadCount > 0 ? L("已标为已读", "Marked as read") : L("已标为未读", "Marked as unread"));
    }),
    toggleMute: (t: Topic) => void run(async () => {
      const updated = await api.updateTopic(t.id, { muted: !t.muted });
      onTopicsChange?.((prev) => upsertActiveTopic(prev, updated));
      setActionTopic(null);
      showToast?.(updated.muted ? L("已开启消息免打扰", "Notifications muted") : L("已恢复消息提醒", "Notifications unmuted"));
    }),
    archive: (t: Topic) => void run(async () => {
      await api.updateTopic(t.id, { archived: true });
      onTopicsChange?.((prev) => prev.filter((item) => item.id !== t.id));
      setActionTopic(null);
      showToast?.(L("已归档话题", "Topic archived"));
    }),
  };
}

export function MobileChatsTab(props: MobileChatsTabProps) {
  const {
    view, onChangeView, topicPendingCounts, activeHost, activeTopic, topics, projects,
    agentById, friendsByDeviceId, hostConnecting, hostDataLoading, hostConfirmedOffline,
    hostLoadError, L, onSelectTopic, onTopicsChange, onOpenNewTopic, onOpenDevices,
    onRetryConnection, showToast, pendingShare, onClearPendingShare,
  } = props;
  const { resolvedLocale } = useI18n();
  const searchInput = useRef<HTMLInputElement>(null);
  const { tab = "all", searchOpen = false, query = "", quick = "all", project = "", expanded = {} } = view;
  const trimmedQuery = query.trim();
  const inSearchMode = searchOpen || Boolean(trimmedQuery);
  const drill = inSearchMode ? null : view.drill;
  const [msgHits, setMsgHits] = useState<MessageSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const searchSeqRef = useRef(0);
  const actions = useMobileTopicQuickActions({ onTopicsChange, showToast, L });

  const closeSearch = useCallback(() => {
    searchInput.current?.blur();
    onChangeView({ ...view, searchOpen: false, query: "", quick: "all" });
  }, [onChangeView, view]);
  useMobileDismiss(inSearchMode, closeSearch);
  useMobileDismiss(Boolean(drill) && !inSearchMode, () => onChangeView({ ...view, drill: null }));
  useEffect(() => { if (searchOpen) searchInput.current?.focus(); }, [searchOpen]);

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    if (!trimmedQuery || !activeHost?.online) { setMsgHits([]); setSearching(false); return; }
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api.search({ q: trimmedQuery, archived: "exclude", limit: 30 })
        .then((res) => { if (searchSeqRef.current === seq) setMsgHits(res.messages ?? []); })
        .catch(() => { if (searchSeqRef.current === seq) setMsgHits([]); })
        .finally(() => { if (searchSeqRef.current === seq) setSearching(false); });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery, activeHost?.deviceId, activeHost?.online]);

  const effectiveQuick: TopicQuickFilter = drill?.kind === "status" ? (drill.key as TopicQuickFilter) : quick;
  const effectiveProject = drill?.kind === "project" ? drill.key : project;
  const defaultCollapsed = effectiveQuick === "all" || effectiveQuick === "pinned";
  const { filteredTopics, orderedTopics, hidden, parents } = useMemo(() => {
    const filtered = filterTopicsBySelection(topics, trimmedQuery, effectiveQuick, effectiveProject);
    const parentMap = new Map(topics.filter((t) => !t.archived && !isSocialChatTopic(t)).map((t) => [t.id, getTopicDisplayTitle(t.title, L)]));
    const pool = defaultCollapsed ? topics : filtered;
    const candidates = trimmedQuery ? [] : pool.filter((t) => parentMap.has(t.id) && isHiddenSubtopic(t, topicPendingCounts));
    const ids = new Set(filtered.map((t) => t.id));
    const anchors = filtered.filter((t) => !isHiddenSubtopic(t, topicPendingCounts) || !ids.has(t.sourceTopicId ?? ""));
    const attached = collectAttachedHiddenSubtopicIds(anchors, candidates);
    const { pinnedItems, regularItems } = splitPinnedTopics(filtered.filter((t) => !attached.has(t.id)));
    return { filteredTopics: filtered, orderedTopics: [...pinnedItems, ...regularItems], hidden: indexHiddenSubtopics(candidates.filter((t) => attached.has(t.id))), parents: parentMap };
  }, [topics, trimmedQuery, effectiveQuick, effectiveProject, defaultCollapsed, topicPendingCounts, L]);

  const projectDot = useMemo(() => {
    let working = false;
    for (const t of topics) {
      if (t.archived || isSocialChatTopic(t)) continue;
      if (t.status === "needs_reply" || t.status === "error") return "attn" as const;
      if (t.status === "working") working = true;
    }
    return working ? ("active" as const) : undefined;
  }, [topics]);

  // Status filters start open. Keep their collapse overrides separate from normal expansions.
  const prefix = defaultCollapsed ? "" : `${effectiveQuick}:`;
  const tree: ChatTree = {
    parents, hidden, defaultCollapsed,
    expanded: prefix ? Object.fromEntries([...hidden.keys()].map((id) => [id, expanded[prefix + id]])) : expanded,
    toggle: (id) => onChangeView({ ...view, expanded: { ...expanded, [prefix + id]: !expanded[prefix + id] } }),
  };

  return (
    <div className="m-tab-page">
      {drill && !inSearchMode && activeHost ? (
        <header className="m-sub-header">
          <button type="button" className="m-head-back" onClick={() => onChangeView({ ...view, drill: null })}>
            <ChevronLeft size={19} /><span>{L("项目", "Projects")}</span>
          </button>
          <h1 className="m-sub-title">{drill.title}</h1>
          <button type="button" className="m-wx-ico-btn" onClick={onOpenNewTopic} aria-label={L("新建话题", "New topic")}>
            <Plus size={18} />
          </button>
        </header>
      ) : (
        <MobileWxHeader
          tabs={[{ id: "all", label: L("全部", "All") }, { id: "projects", label: L("项目", "Projects"), dot: projectDot }]}
          activeTab={tab}
          tabListLabel={L("对话视图切换", "Chats views")}
          activeHost={activeHost}
          hostConnecting={hostConnecting}
          searchOpen={inSearchMode}
          searchQuery={query}
          searchPlaceholder={L("搜索话题、项目或聊天内容…", "Search topics, projects, or messages…")}
          searchAriaLabel={L("全局搜索对话", "Search conversations")}
          searchInputRef={searchInput}
          L={L}
          onSelectTab={(next) => onChangeView({ ...view, tab: next, drill: null })}
          onSearchChange={(q) => onChangeView({ ...view, searchOpen: true, query: q })}
          onCloseSearch={closeSearch}
          onOpenDevices={onOpenDevices}
          rightAction={
            activeHost && (
              <button type="button" className="m-wx-ico-btn" onClick={onOpenNewTopic} aria-label={L("新建话题", "New topic")} title={L("新建话题", "New topic")}>
                <CirclePlus size={19} strokeWidth={1.85} />
              </button>
            )
          }
        />
      )}

      {!activeHost ? (
        <MobileUnpairedEmpty
          description={L("扫描电脑端设置里的远程互联二维码，端到端加密访问全部话题与工作台。", "Scan the QR code in desktop Settings to access topics and workbench end-to-end encrypted.")}
          L={L}
          onOpenDevices={onOpenDevices}
        />
      ) : (
        <>
          <MobileOfflineBanner activeHost={activeHost} hostConfirmedOffline={hostConfirmedOffline} hostLoadError={hostLoadError} L={L} onRetryConnection={onRetryConnection} />
          {pendingShare && (
            <div className="m-conn-bar">
              <span className="m-dot is-on" />
              <span className="m-conn-bar-txt">
                {pendingShare.files.length > 0
                  ? L(`待填入分享（${pendingShare.files.length} 个附件）· 点下方任意话题带入`, `Shared (${pendingShare.files.length} files) · tap any topic to insert`)
                  : L("待填入分享文字 · 点下方任意话题带入", "Shared text ready · tap any topic to insert")}
              </span>
              {onClearPendingShare && (
                <button type="button" className="m-conn-bar-btn" onClick={onClearPendingShare}><span>{L("取消", "Cancel")}</span></button>
              )}
            </div>
          )}
          {hostDataLoading ? (
            <div className="m-wx-stream"><div className="m-bs-empty">{hostConnecting ? L("正在连接电脑…", "Connecting…") : L("正在加载话题…", "Loading topics…")}</div></div>
          ) : (hostConfirmedOffline || hostLoadError) && topics.length === 0 ? (
            <div className="m-wx-stream"><div className="m-bs-empty">{L("暂时无法获取话题，请检查电脑连接", "Topics unavailable. Check the computer connection.")}</div></div>
          ) : inSearchMode ? (
            <MobileChatsSearchPane
              view={view} onChangeView={onChangeView} trimmedQuery={trimmedQuery} quickFilter={quick}
              filteredTopics={filteredTopics} orderedTopics={orderedTopics} tree={tree} msgHits={msgHits}
              searching={searching} activeTopicId={activeTopic?.id} agentById={agentById}
              friendsByDeviceId={friendsByDeviceId} resolvedLocale={resolvedLocale} L={L}
              onSelectTopic={onSelectTopic} onOpenActions={actions.open}
            />
          ) : tab === "projects" && !drill ? (
            <MobileProjectsDirectory topicPendingCounts={topicPendingCounts} topics={topics} projects={projects} L={L} onDrill={(d) => onChangeView({ ...view, tab: "projects", drill: d })} />
          ) : (
            <div className="m-wx-stream">
              {!drill && <MobileWxScrollSearch L={L} onOpen={() => onChangeView({ ...view, searchOpen: true })} />}
              {orderedTopics.length === 0 ? (
                <div className="m-bs-empty">{L("当前筛选下暂无话题", "No topics match this filter")}</div>
              ) : (
                <ChatTopicRows
                  topics={orderedTopics} tree={tree} activeTopicId={activeTopic?.id}
                  hideProject={drill?.kind === "project" && drill.key !== GENERAL_PROJECT_ID}
                  agentById={agentById} friendsByDeviceId={friendsByDeviceId} resolvedLocale={resolvedLocale}
                  L={L} onSelectTopic={(tid) => onSelectTopic(tid)} onOpenActions={actions.open}
                />
              )}
            </div>
          )}
        </>
      )}

      <MobileTopicActionSheet
        topic={actions.actionTopic}
        busy={actions.busy}
        {...(() => {
          const peer =
            activeHost?.online && actions.actionTopic && friendsByDeviceId
              ? resolveFriendThreadPeer(actions.actionTopic, friendsByDeviceId)
              : null;
          if (peer?.kind !== "friend" || !props.onOpenFriendChat) return {};
          return {
            friendPeerName: peer.name,
            openingFriend: props.openingFriendDeviceId === peer.deviceId,
            onOpenFriendChat: () => {
              actions.close();
              void props.onOpenFriendChat?.(peer.deviceId);
            },
          };
        })()}
        L={L} onClose={actions.close}
        onTogglePin={actions.togglePin} onToggleRead={actions.toggleRead}
        onToggleMute={actions.toggleMute} onArchive={actions.archive}
      />
    </div>
  );
}
