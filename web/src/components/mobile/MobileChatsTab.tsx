import { PanelLeftClose, PanelLeftOpen, Plus, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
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
import type { RelayHostState } from "../../lib/relayClient";
import { isAttentionTopic, isHiddenSubtopic, mergeTopicListByRead, upsertActiveTopic } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { collectAttachedHiddenSubtopicIds, indexHiddenSubtopics } from "../../lib/topicTree";
import { SearchField } from "../../ui/SearchField";
import { MobileChatsSearchPane, RailTopicRows, type ChatTree } from "./MobileChatsList";
import {
  buildProjectRailMeta,
  GENERAL_PROJECT_ID,
  LIVE_RAIL_ID,
  MobileProjectRail,
  MobileTopicActionSheet,
  summarizeRailBucket,
  useMobileRailSwipe,
  type ProjectRailMeta,
} from "./MobileChatsSubViews";
import { MobileHostPill, MobileOfflineBanner, MobileUnpairedEmpty } from "./MobileTabChrome";
import type { TopicQuickFilter } from "./mobileTypes";
import "./MobileChatsRail.css";

export { buildProjectRailMeta };

export interface MobileChatsView {
  rail?: string;
  railCollapsed?: boolean;
  searchOpen?: boolean;
  query?: string;
  quick?: TopicQuickFilter;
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
  onOpenNewTopic: (defaultProjectId?: string) => void;
  creatingTopic?: boolean;
  onOpenDevices: () => void;
  onRetryConnection: () => void;
  showToast?: (msg: string) => void;
  pendingShare?: { id: number; text: string; files: File[] } | null;
  onClearPendingShare?: () => void;
}

function filterTopicsBySelection(
  topics: Topic[],
  query: string,
  quick: TopicQuickFilter,
  rail: string,
  pending?: ReadonlyMap<string, number>,
): Topic[] {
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
  if (quick === "all") {
    if (rail === GENERAL_PROJECT_ID) list = list.filter((t) => t.projects.length === 0);
    else if (rail && rail !== LIVE_RAIL_ID) list = list.filter((t) => t.projects.some((p) => p.id === rail));
  }
  if (quick === "active") list = list.filter((t) => t.status === "working");
  else if (quick === "unread") list = list.filter((t) => t.unreadCount > 0);
  else if (quick === "needs_reply") list = list.filter((t) => isAttentionTopic(t, pending));
  else if (quick === "pinned") list = list.filter((t) => t.pinned);
  else if (quick === "subtopics") list = list.filter((t) => t.isSubtopic);
  return list;
}

function statusUrgency(t: Topic): number {
  if (t.status === "error") return 0;
  if (t.status === "needs_reply") return 1;
  if (t.status === "working") return 2;
  return 3;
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

function MobileChatsHeader({
  inSearchMode,
  activeHost,
  hostConnecting,
  query,
  searchInput,
  L,
  onOpenDevices,
  onOpenSearch,
  onQueryChange,
  onCloseSearch,
}: {
  inSearchMode: boolean;
  activeHost: RelayHostState | undefined;
  hostConnecting: boolean;
  query: string;
  searchInput: React.RefObject<HTMLInputElement | null>;
  L: (zh: string, en: string) => string;
  onOpenDevices: () => void;
  onOpenSearch: () => void;
  onQueryChange: (q: string) => void;
  onCloseSearch: () => void;
}) {
  if (inSearchMode && activeHost) {
    return (
      <div className="m-wx-inline-search">
        <div className="m-wx-inline-search-field">
          <SearchField
            inputRef={searchInput}
            value={query}
            onChange={onQueryChange}
            variant="card"
            size="md"
            fullWidth
            placeholder={L("搜索话题、项目或聊天内容…", "Search topics, projects, or messages…")}
            ariaLabel={L("全局搜索对话", "Search conversations")}
          />
        </div>
        <button type="button" className="m-wx-cancel-btn" onClick={onCloseSearch}>
          {L("取消", "Cancel")}
        </button>
      </div>
    );
  }
  return (
    <header className="m-rail-header">
      <MobileHostPill
        activeHost={activeHost}
        hostConnecting={hostConnecting}
        variant="inline"
        L={L}
        onOpenDevices={onOpenDevices}
      />
      {activeHost && (
        <button
          type="button"
          className="m-rail-search-trigger"
          onClick={onOpenSearch}
          aria-label={L("搜索话题、项目或聊天内容", "Search topics, projects, or messages")}
        >
          <Search size={14} strokeWidth={2} />
          <span>{L("搜索…", "Search…")}</span>
        </button>
      )}
    </header>
  );
}

function MobileChatsPane({
  showRail,
  railCollapsed,
  railAlertDot,
  paneTitle,
  paneSubtitle,
  selectedProject,
  selectedRail,
  newTopicDefaultProjectId,
  primaryTopics,
  pinnedIdleTopics,
  tree,
  activeTopicId,
  projectMeta,
  agentById,
  friendsByDeviceId,
  resolvedLocale,
  L,
  onToggleRail,
  onOpenNewTopic,
  creatingTopic = false,
  onSelectTopic,
  onOpenActions,
}: {
  showRail: boolean;
  railCollapsed: boolean;
  railAlertDot: "attn" | "active" | undefined;
  paneTitle: string;
  paneSubtitle: string;
  selectedProject: Project | undefined;
  selectedRail: string;
  newTopicDefaultProjectId: string | undefined;
  primaryTopics: Topic[];
  pinnedIdleTopics: Topic[];
  tree: ChatTree;
  activeTopicId: string | undefined;
  projectMeta: ReadonlyMap<string, ProjectRailMeta>;
  agentById: Map<string, Agent>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  resolvedLocale?: Locale;
  L: (zh: string, en: string) => string;
  onToggleRail: () => void;
  onOpenNewTopic: (defaultProjectId?: string) => void;
  creatingTopic?: boolean;
  onSelectTopic: (tid: string) => void;
  onOpenActions?: (t: Topic) => void;
}) {
  return (
    <section className={`m-rail-pane${!showRail || railCollapsed ? " is-full" : ""}`}>
      <div className="m-rail-pane-head">
        <div className="m-rail-pane-head-left">
          {showRail && (
            <button
              type="button"
              className="m-rail-toggle-btn"
              onClick={onToggleRail}
              aria-expanded={!railCollapsed}
              aria-label={railCollapsed ? L("展开项目栏", "Show project rail") : L("收起项目栏", "Hide project rail")}
              title={railCollapsed ? L("展开项目栏（也可右滑）", "Show project rail (or swipe right)") : L("收起项目栏（也可左滑）", "Hide project rail (or swipe left)")}
            >
              {railCollapsed ? <PanelLeftOpen size={16} strokeWidth={1.85} /> : <PanelLeftClose size={16} strokeWidth={1.85} />}
              {railCollapsed && railAlertDot && (
                <span className={`m-rail-toggle-dot${railAlertDot === "attn" ? " is-attn" : ""}`} aria-hidden="true" />
              )}
            </button>
          )}
          <div className="m-rail-pane-meta">
            <h1 className="m-rail-pane-title">{paneTitle}</h1>
            <span className="m-rail-pane-sub">{paneSubtitle}</span>
          </div>
        </div>
        <button
          type="button"
          className="m-rail-new-btn"
          disabled={creatingTopic}
          aria-busy={creatingTopic || undefined}
          onClick={() => onOpenNewTopic(newTopicDefaultProjectId)}
          aria-label={selectedProject ? L(`在 ${selectedProject.name} 新建话题`, `New topic in ${selectedProject.name}`) : L("新建话题", "New topic")}
        >
          <Plus size={14} strokeWidth={2.2} />
          <span>{L("新建", "New")}</span>
        </button>
      </div>

      <div key={selectedRail} className="m-rail-stream">
        {primaryTopics.length === 0 && pinnedIdleTopics.length === 0 ? (
          <div className="m-bs-empty">
            {selectedProject
              ? L(`「${selectedProject.name}」暂无会话，点右上角新建`, `No topics in ${selectedProject.name} yet`)
              : L("当前筛选下暂无话题", "No topics match this filter")}
          </div>
        ) : (
          <>
            {primaryTopics.length > 0 && (
              <RailTopicRows
                topics={primaryTopics}
                rootPriority={statusUrgency}
                tree={tree}
                activeTopicId={activeTopicId}
                hideProject={Boolean(selectedProject) || selectedRail === GENERAL_PROJECT_ID}
                projectMeta={projectMeta}
                agentById={agentById}
                friendsByDeviceId={friendsByDeviceId}
                resolvedLocale={resolvedLocale}
                L={L}
                onSelectTopic={onSelectTopic}
                onOpenActions={onOpenActions}
              />
            )}
            {pinnedIdleTopics.length > 0 && (
              <>
                {primaryTopics.length > 0 && (
                  <div className="m-rail-sec-hd">{L("置顶常驻", "Pinned")}</div>
                )}
                <RailTopicRows
                  topics={pinnedIdleTopics}
                  tree={tree}
                  activeTopicId={activeTopicId}
                  hideProject={Boolean(selectedProject) || selectedRail === GENERAL_PROJECT_ID}
                  projectMeta={projectMeta}
                  agentById={agentById}
                  friendsByDeviceId={friendsByDeviceId}
                  resolvedLocale={resolvedLocale}
                  L={L}
                  onSelectTopic={onSelectTopic}
                  onOpenActions={onOpenActions}
                />
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function useMobileMessageSearch(trimmedQuery: string, activeHost: RelayHostState | undefined) {
  const [msgHits, setMsgHits] = useState<MessageSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const seqRef = useRef(0);
  useEffect(() => {
    const seq = ++seqRef.current;
    if (!trimmedQuery || !activeHost?.online) {
      setMsgHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api.search({ q: trimmedQuery, archived: "exclude", limit: 30 })
        .then((res) => { if (seqRef.current === seq) setMsgHits(res.messages ?? []); })
        .catch(() => { if (seqRef.current === seq) setMsgHits([]); })
        .finally(() => { if (seqRef.current === seq) setSearching(false); });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery, activeHost?.deviceId, activeHost?.online]);
  return { msgHits, searching };
}

function buildMobileChatsDisplay(
  topics: Topic[],
  workspaceTopics: Topic[],
  trimmedQuery: string,
  quick: TopicQuickFilter,
  selectedRail: string,
  defaultCollapsed: boolean,
  topicPendingCounts: ReadonlyMap<string, number>,
  L: (zh: string, en: string) => string,
) {
  const filtered = filterTopicsBySelection(topics, trimmedQuery, quick, selectedRail, topicPendingCounts);
  const parentMap = new Map(workspaceTopics.map((t) => [t.id, getTopicDisplayTitle(t.title, L)]));
  const pool = defaultCollapsed ? topics : filtered;
  const candidates = trimmedQuery ? [] : pool.filter((t) => parentMap.has(t.id) && isHiddenSubtopic(t, topicPendingCounts));
  const ids = new Set(filtered.map((t) => t.id));
  const anchors = filtered.filter((t) => !isHiddenSubtopic(t, topicPendingCounts) || !ids.has(t.sourceTopicId ?? ""));
  const attached = collectAttachedHiddenSubtopicIds(anchors, candidates);
  const visibleRoots = filtered.filter((t) => !attached.has(t.id));
  const splitPinnedIdle = !trimmedQuery && quick === "all";
  const pinnedIdle = (t: Topic) => t.pinned && t.status === "idle";
  return {
    filteredTopics: filtered,
    visibleRoots,
    pinnedIdleTopics: splitPinnedIdle ? visibleRoots.filter(pinnedIdle) : [],
    primaryTopics: splitPinnedIdle ? visibleRoots.filter((t) => !pinnedIdle(t)) : visibleRoots,
    hidden: indexHiddenSubtopics(candidates.filter((t) => attached.has(t.id))),
    parents: parentMap,
  };
}

export function MobileChatsTab(props: MobileChatsTabProps) {
  const {
    view, onChangeView, topicPendingCounts, activeHost, activeTopic, topics, projects,
    agentById, friendsByDeviceId, hostConnecting, hostDataLoading, hostConfirmedOffline,
    hostLoadError, L, onSelectTopic, onTopicsChange, onOpenNewTopic, creatingTopic, onOpenDevices,
    onRetryConnection, showToast, pendingShare, onClearPendingShare,
  } = props;
  const { resolvedLocale } = useI18n();
  const searchInput = useRef<HTMLInputElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const { searchOpen = false, query = "", quick = "all", expanded = {}, railCollapsed = false } = view;
  const trimmedQuery = query.trim();
  const inSearchMode = searchOpen || Boolean(trimmedQuery);
  const { msgHits, searching } = useMobileMessageSearch(trimmedQuery, activeHost);
  const actions = useMobileTopicQuickActions({ onTopicsChange, showToast, L });
  const setRailCollapsed = useCallback(
    (next: boolean) => onChangeView({ ...view, railCollapsed: next }),
    [onChangeView, view],
  );
  const railSwipe = useMobileRailSwipe({
    enabled: projects.length > 0 && !inSearchMode,
    collapsed: railCollapsed,
    railRef,
    onSetCollapsed: setRailCollapsed,
  });

  const closeSearch = useCallback(() => {
    searchInput.current?.blur();
    onChangeView({ ...view, searchOpen: false, query: "", quick: "all" });
  }, [onChangeView, view]);
  useMobileDismiss(inSearchMode, closeSearch);
  useEffect(() => { if (searchOpen) searchInput.current?.focus(); }, [searchOpen]);

  const projectMeta = useMemo(() => buildProjectRailMeta(projects), [projects]);
  const selectedRail = view.rail === LIVE_RAIL_ID || view.rail === GENERAL_PROJECT_ID || (view.rail && projects.some((p) => p.id === view.rail))
    ? view.rail
    : LIVE_RAIL_ID;
  const selectedProject = selectedRail !== LIVE_RAIL_ID && selectedRail !== GENERAL_PROJECT_ID
    ? projects.find((p) => p.id === selectedRail)
    : undefined;

  const workspaceTopics = useMemo(
    () => topics.filter((t) => !t.archived && !isSocialChatTopic(t)),
    [topics],
  );
  const railStats = useMemo(() => {
    const live = summarizeRailBucket(workspaceTopics, topicPendingCounts);
    const general = summarizeRailBucket(workspaceTopics.filter((t) => t.projects.length === 0), topicPendingCounts);
    const byProject = new Map(
      projects.map((p) => [p.id, summarizeRailBucket(workspaceTopics.filter((t) => t.projects.some((tp) => tp.id === p.id)), topicPendingCounts)]),
    );
    return { live, general, byProject };
  }, [workspaceTopics, projects, topicPendingCounts]);

  const defaultCollapsed = quick === "all" || quick === "pinned";
  const { filteredTopics, visibleRoots, pinnedIdleTopics, primaryTopics, hidden, parents } = useMemo(
    () => buildMobileChatsDisplay(topics, workspaceTopics, trimmedQuery, quick, selectedRail, defaultCollapsed, topicPendingCounts, L),
    [topics, workspaceTopics, trimmedQuery, quick, selectedRail, defaultCollapsed, topicPendingCounts, L],
  );

  const prefix = defaultCollapsed ? "" : `${quick}:`;
  const tree: ChatTree = {
    parents, hidden, defaultCollapsed,
    expanded: prefix ? Object.fromEntries([...hidden.keys()].map((id) => [id, expanded[prefix + id]])) : expanded,
    toggle: (id) => onChangeView({ ...view, expanded: { ...expanded, [prefix + id]: !expanded[prefix + id] } }),
  };

  const paneTitle = selectedProject
    ? selectedProject.name
    : selectedRail === GENERAL_PROJECT_ID
      ? L("伙伴与纯讨论", "General & Companion")
      : L("全部动态", "Active & All");
  const paneBucket = selectedProject
    ? railStats.byProject.get(selectedProject.id)
    : selectedRail === GENERAL_PROJECT_ID
      ? railStats.general
      : railStats.live;
  const visibleCount = primaryTopics.length + pinnedIdleTopics.length;
  const paneSubtitle = paneBucket && paneBucket.working > 0
    ? L(`${paneBucket.working} 干活中 · ${visibleCount} 条会话`, `${paneBucket.working} working · ${visibleCount} topics`)
    : L(`${visibleCount} 条会话`, `${visibleCount} topics`);
  const newTopicDefaultProjectId = selectedProject ? selectedProject.id : selectedRail === GENERAL_PROJECT_ID ? "" : undefined;
  const showRail = projects.length > 0;
  const railAlertDot = railStats.live.attention > 0 ? "attn" : railStats.live.working > 0 ? "active" : undefined;
  const actionFriendPeer = activeHost?.online && actions.actionTopic && friendsByDeviceId
    ? resolveFriendThreadPeer(actions.actionTopic, friendsByDeviceId)
    : null;

  return (
    <div className="m-tab-page">
      <MobileChatsHeader
        inSearchMode={inSearchMode}
        activeHost={activeHost}
        hostConnecting={hostConnecting}
        query={query}
        searchInput={searchInput}
        L={L}
        onOpenDevices={onOpenDevices}
        onOpenSearch={() => onChangeView({ ...view, searchOpen: true })}
        onQueryChange={(q) => onChangeView({ ...view, searchOpen: true, query: q })}
        onCloseSearch={closeSearch}
      />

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
            <div className="m-rail-stream"><div className="m-bs-empty">{hostConnecting ? L("正在连接电脑…", "Connecting…") : L("正在加载话题…", "Loading topics…")}</div></div>
          ) : (hostConfirmedOffline || hostLoadError) && topics.length === 0 ? (
            <div className="m-rail-stream"><div className="m-bs-empty">{L("暂时无法获取话题，请检查电脑连接", "Topics unavailable. Check the computer connection.")}</div></div>
          ) : inSearchMode ? (
            <MobileChatsSearchPane
              quickFilter={quick} trimmedQuery={trimmedQuery}
              filteredTopics={filteredTopics} visibleRoots={visibleRoots} tree={tree}
              projectMeta={projectMeta} msgHits={msgHits} searching={searching}
              activeTopicId={activeTopic?.id} agentById={agentById}
              friendsByDeviceId={friendsByDeviceId} resolvedLocale={resolvedLocale} L={L}
              onSelectQuick={(next) => onChangeView({ ...view, searchOpen: true, quick: next })}
              onSelectTopic={onSelectTopic} onOpenActions={actions.open}
            />
          ) : (
            <div className="m-rail-split" {...railSwipe}>
              {showRail && (
                <MobileProjectRail
                  railRef={railRef} collapsed={railCollapsed}
                  projects={projects} projectMeta={projectMeta} selectedRail={selectedRail}
                  liveStats={railStats.live} generalStats={railStats.general} projectStats={railStats.byProject}
                  L={L} onSelectRail={(rail) => onChangeView({ ...view, rail, quick: "all" })}
                />
              )}
              <MobileChatsPane
                showRail={showRail} railCollapsed={railCollapsed} railAlertDot={railAlertDot}
                paneTitle={paneTitle} paneSubtitle={paneSubtitle}
                selectedProject={selectedProject} selectedRail={selectedRail}
                newTopicDefaultProjectId={newTopicDefaultProjectId}
                primaryTopics={primaryTopics} pinnedIdleTopics={pinnedIdleTopics} tree={tree}
                activeTopicId={activeTopic?.id} projectMeta={projectMeta}
                agentById={agentById} friendsByDeviceId={friendsByDeviceId}
                resolvedLocale={resolvedLocale} L={L}
                onToggleRail={() => setRailCollapsed(!railCollapsed)}
                onOpenNewTopic={onOpenNewTopic} creatingTopic={creatingTopic} onSelectTopic={(tid) => onSelectTopic(tid)}
                onOpenActions={actions.open}
              />
            </div>
          )}
        </>
      )}

      <MobileTopicActionSheet
        topic={actions.actionTopic}
        busy={actions.busy}
        friendPeerName={actionFriendPeer?.kind === "friend" ? actionFriendPeer.name : undefined}
        openingFriend={actionFriendPeer?.kind === "friend" && props.openingFriendDeviceId === actionFriendPeer.deviceId}
        onOpenFriendChat={actionFriendPeer?.kind === "friend" && props.onOpenFriendChat
          ? () => { actions.close(); void props.onOpenFriendChat?.(actionFriendPeer.deviceId); }
          : undefined}
        L={L} onClose={actions.close}
        onTogglePin={actions.togglePin} onToggleRead={actions.toggleRead}
        onToggleMute={actions.toggleMute} onArchive={actions.archive}
      />
    </div>
  );
}
