import { Cat, Inbox, Plus } from "lucide-react";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isAgentReady,
  isFriendTopic,
  type Agent,
  type CatGroupView,
  type CompanionSnapshot,
  type FriendView,
  type GroupResult,
  type Project,
  type Topic,
} from "../lib/api";
import {
  buildCompanionSidebarStatus,
  buildCompanionSidebarTooltip,
} from "../lib/companionDisplay";
import { useI18n } from "../lib/i18n";
import {
  DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  type NewTopicButtonPosition,
} from "../lib/newTopicPrefs";
import { getTopicDisplayTitle } from "../lib/topicTitle";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { SidebarSearchStrip } from "./sidebar/SidebarFilterChips";
import { SidebarCatGroupsSection } from "./sidebar/SidebarCatGroups";
import { restoreTopicProjectFocus, TopicProjectDialog } from "./sidebar/TopicProjectDialog";
import type { SidebarRowContext } from "./sidebar/SidebarTopicRows";
import { useSidebarDrag } from "./sidebar/useSidebarDrag";
import { useSidebarFeedback } from "./sidebar/useSidebarFeedback";
import { useSidebarState } from "./sidebar/useSidebarState";
import { useSidebarScrollGutter, useSidebarViewMenu } from "./sidebar/useSidebarViewMenu";
import {
  SidebarNewTopicAction,
  SidebarOverlays,
  SidebarTopicListArea,
} from "./SidebarParts";
import { getSortLabel } from "./SidebarViewMenu";
import type { TopicContextMenuState } from "../ui/TopicContextMenu";
import { useTopicGroups } from "./sidebar/TopicGroups";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import "./Sidebar.css";

interface SidebarProps {
  onOpenMemberSettings: (id?: string) => void;
  onGroupsChanged: (result: Project | GroupResult) => void;
  onSetPrimaryProject: (topic: Topic, projectId: string) => Promise<Project | undefined>;
  onRegisterProjectPath: (path: string) => Promise<Project>;
  projects?: Project[];
  topics: Topic[];
  archivedTopics?: Topic[];
  archivedTopicsCount?: number;
  archivedTopicsLoading?: boolean;
  onEnsureArchivedTopics?: () => void;
  agents?: Agent[];
  activeTopicId: string | null;
  chatViewActive?: boolean;
  newTopicActive?: boolean;
  inboxActive?: boolean;
  inboxPendingCount?: number;
  inboxButtonRef?: RefObject<HTMLButtonElement | null>;
  companion?: CompanionSnapshot | null;
  companionTopic?: Topic | null;
  onOpenCompanion?: () => void;
  catGroups?: CatGroupView[];
  catGroupsHubAvailable?: boolean;
  friends?: FriendView[];
  onOpenCreateGroup?: () => void;
  topicPendingCounts?: Map<string, number>;
  activeScheduleTopicIds?: Set<string>;
  notificationsMuted?: boolean;
  onToggleMute?: () => void;
  onSelectTopic: (id: string) => void;
  onToggleInbox: () => void;
  onNewTopic: () => void;
  onTogglePin: (t: Topic) => void | Promise<void>;
  onRenameTopic?: (t: Topic, nextTitle: string) => void | Promise<void>;
  onInsertTopicRef?: (t: Topic) => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  onMarkTopicsRead?: (topicIds: string[]) => Promise<Topic[] | void> | void;
  manuallyUnreadTopicId?: string | null;
  onReorderTopics?: (orderedMainIds: string[]) => void | Promise<boolean | void>;
  onArchiveTopic: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onSpawnSubtopic?: (sourceTopic: Topic) => void;
  onDetachTopic?: (topic: Topic) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onDeleteProject?: (project: Project) => Promise<void>;
  onOpenSearch: (initialQuery?: string) => void;
  onSearchQueryChange?: (query: string) => void;
  hideTopSearchBar?: boolean;
  newTopicButtonPosition?: NewTopicButtonPosition;
  width?: number;
}

function SidebarTopNav({
  agents,
  companion,
  companionTopic,
  companionTopicId,
  activeTopicId,
  isTopicSelectionAllowed,
  inboxActive,
  inboxPendingCount,
  inboxButtonRef,
  onOpenCompanion,
  onOpenMemberSettings,
  onToggleInbox,
  isEn,
  t,
  L,
}: {
  agents: Agent[];
  companion: CompanionSnapshot | null;
  companionTopic: Topic | null;
  companionTopicId: string;
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  inboxActive: boolean;
  inboxPendingCount: number;
  inboxButtonRef?: RefObject<HTMLButtonElement | null>;
  onOpenCompanion?: () => void;
  onOpenMemberSettings: (id?: string) => void;
  onToggleInbox: () => void;
  isEn: boolean;
  t: (k: "nav.inbox") => string;
  L: (zh: string, en: string) => string;
}) {
  const companionMainAgent = useMemo(
    () =>
      agents.find((a) => a.id === companion?.config.mainAgentId) ??
      agents.find((a) => a.id === companionTopic?.leadAgentId) ??
      agents[0] ??
      null,
    [agents, companion?.config.mainAgentId, companionTopic?.leadAgentId],
  );
  const companionActive = Boolean(
    isTopicSelectionAllowed && companionTopicId && activeTopicId === companionTopicId,
  );
  const companionUnreadCount = companionActive ? 0 : (companionTopic?.unreadCount ?? 0);
  const companionUnread = companionUnreadCount > 0;
  const companionWorking = companionTopic?.status === "working";
  const companionMainUnavailable = Boolean(companionMainAgent && !isAgentReady(companionMainAgent));
  const companionStatusText = buildCompanionSidebarStatus({
    organizing: companion?.organizing,
    working: companionWorking,
    unread: companionUnread,
    mainAgentUnavailable: companionMainUnavailable,
    lastOrganizeSummary: companion?.config.lastOrganizeSummary,
    isEn,
  });
  const companionTooltip = buildCompanionSidebarTooltip({
    displayName: companionMainAgent?.displayName,
    statusText: companionStatusText,
    isEn,
  });

  return (
    <div className="sb-nav">
      {onOpenCompanion &&
        (companionMainAgent ? (
          <button
            type="button"
            className={`sb-partner-card${companionActive ? " is-selected" : ""}${companionUnread ? " is-unread" : ""}`}
            onClick={onOpenCompanion}
            title={companionTooltip}
          >
            <span className="sb-companion-ava-wrap">
              <AgentAvatar
                agent={companionMainAgent}
                size={AVATAR_SIZE.list}
                showHarnessCorner={false}
              />
              <span
                className={`sb-companion-dot${companion?.organizing ? " is-organizing is-breathing" : ""}`}
                aria-hidden="true"
              />
            </span>
            <span className="sb-partner-body">
              <span className="sb-partner-top">
                <span className="sb-partner-title">{L("伙伴", "Companion")}</span>
                <span className="sb-partner-catname">{companionMainAgent.displayName}</span>
              </span>
              <span
                className={`sb-partner-sub${
                  companion?.organizing
                    ? " is-organizing"
                    : companionUnread
                      ? " is-unread"
                      : ""
                }`}
              >
                {companionStatusText}
              </span>
            </span>
            {(companionWorking || companionUnread) && (
              <span className="sb-partner-right">
                {companionWorking && <WorkingIndicator size={11} />}
                {companionUnread && (
                  <span
                    className="sb-inbox-badge"
                    aria-label={L(
                      `${companionUnreadCount} 条未读消息`,
                      `${companionUnreadCount} unread`,
                    )}
                  >
                    {companionUnreadCount > 99 ? "99+" : companionUnreadCount}
                  </span>
                )}
              </span>
            )}
          </button>
        ) : (
          <div
            className={`sb-partner-card is-setup${companionActive ? " is-selected" : ""}`}
          >
            <button
              type="button"
              className="sb-partner-hit"
              onClick={onOpenCompanion}
              title={companionTooltip}
              aria-label={L("打开伙伴对话", "Open Companion")}
            />
            <span className="sb-companion-ava-wrap">
              <span className="sb-partner-ava-placeholder" aria-hidden="true">
                <Cat size={16} strokeWidth={1.8} />
              </span>
            </span>
            <span className="sb-partner-body">
              <span className="sb-partner-top">
                <span className="sb-partner-title">{L("伙伴", "Companion")}</span>
                <button
                  type="button"
                  className="sb-companion-setup-btn"
                  title={L("前往成员设置配置主猫", "Open member settings to configure a Main Cat")}
                  onClick={() => onOpenMemberSettings()}
                >
                  {L("去配置", "Set up")}
                </button>
              </span>
              <span className="sb-partner-sub">
                {L("未配置主猫，点击右侧去设置", "No Main Cat yet — click Set up")}
              </span>
            </span>
          </div>
        ))}
      <button
        ref={inboxButtonRef}
        type="button"
        className={`sb-nav-item${inboxActive ? " is-selected" : ""}`}
        onClick={onToggleInbox}
        aria-expanded={inboxActive}
        aria-haspopup="dialog"
        title={
          isEn
            ? "Inbox (approvals · decisions · @mentions · errors)"
            : "收件箱（待审批 · 方案拍板 · @ 我 · 报错）"
        }
      >
        <Inbox size={15} strokeWidth={1.8} />
        <span>{t("nav.inbox")}</span>
        <span className="sb-inbox-right">
          <span className={`sb-inbox-badge${inboxPendingCount === 0 ? " is-zero" : ""}`}>
            {inboxPendingCount > 99 ? "99+" : inboxPendingCount}
          </span>
        </span>
      </button>
    </div>
  );
}

function useSidebarRename(onRenameTopic?: (t: Topic, nextTitle: string) => void | Promise<void>) {
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCommittedRef = useRef(false);

  useEffect(() => {
    if (!renamingTopicId) return;
    const el = renameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [renamingTopicId]);

  const startRenameTopic = useCallback((topic: Topic) => {
    renameCommittedRef.current = false;
    setRenamingTopicId(topic.id);
    setRenameDraft(topic.title);
  }, []);

  const cancelRenameTopic = useCallback(() => {
    renameCommittedRef.current = true;
    setRenamingTopicId(null);
  }, []);

  const commitRenameTopic = useCallback(
    (topic: Topic) => {
      if (renameCommittedRef.current) return;
      renameCommittedRef.current = true;
      const next = renameDraft.trim();
      setRenamingTopicId(null);
      if (next && next !== topic.title && onRenameTopic) {
        void onRenameTopic(topic, next);
      }
    },
    [renameDraft, onRenameTopic],
  );

  return {
    renamingTopicId,
    renameDraft,
    setRenameDraft,
    renameInputRef,
    startRenameTopic,
    cancelRenameTopic,
    commitRenameTopic,
  };
}

function useScrollActiveTopicIntoView({
  listRef,
  activeTopicId,
  isTopicSelectionAllowed,
  useProjectGroups,
  activePinned,
  collapsedProjectIds,
  collapsedParentIds,
  folderDisplayLimits,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  useProjectGroups: boolean;
  activePinned: boolean;
  collapsedProjectIds: Record<string, boolean>;
  collapsedParentIds: Record<string, boolean>;
  folderDisplayLimits: Record<string, number>;
}) {
  const pendingScrollRef = useRef(false);

  useEffect(() => {
    pendingScrollRef.current = Boolean(isTopicSelectionAllowed && activeTopicId);
  }, [activeTopicId, isTopicSelectionAllowed, useProjectGroups, activePinned]);

  useEffect(() => {
    if (!pendingScrollRef.current || !isTopicSelectionAllowed || !activeTopicId) return;
    const raf = window.requestAnimationFrame(() => {
      const container = listRef.current;
      if (!container) return;
      const selected = container.querySelector<HTMLElement>(".topic-row.is-selected");
      if (selected && typeof selected.scrollIntoView === "function") {
        selected.scrollIntoView({ block: "nearest", behavior: "auto" });
        pendingScrollRef.current = false;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    listRef,
    activeTopicId,
    isTopicSelectionAllowed,
    useProjectGroups,
    activePinned,
    collapsedProjectIds,
    collapsedParentIds,
    folderDisplayLimits,
  ]);
}

type SidebarRowContextCallbacks = Pick<
  SidebarRowContext,
  | "activeTopicId"
  | "isTopicSelectionAllowed"
  | "manuallyUnreadTopicId"
  | "ctxMenuTopicId"
  | "activeScheduleTopicIds"
  | "topicPendingCounts"
  | "onReorderTopics"
  | "onReorderTopicsRef"
  | "onSelectTopic"
  | "onOpenContextMenu"
  | "onOpenContextMenuAt"
  | "onTogglePin"
  | "onUnarchiveTopic"
>;

function buildSidebarRowContext(
  args: SidebarRowContextCallbacks & {
    rename: ReturnType<typeof useSidebarRename>;
    drag: ReturnType<typeof useSidebarDrag>;
    onMoveTopicToGroup: (project: Project, topic: Topic, targetGroup: string) => void;
    onNotifyManualSortNeeded: () => void;
    state: ReturnType<typeof useSidebarState>;
  },
): SidebarRowContext {
  const { rename, drag, state, ...rest } = args;
  return {
    ...rest,
    renamingTopicId: rename.renamingTopicId,
    renameDraft: rename.renameDraft,
    renameInputRef: rename.renameInputRef,
    onRenameDraftChange: rename.setRenameDraft,
    onCommitRename: rename.commitRenameTopic,
    onCancelRename: rename.cancelRenameTopic,
    draggingKey: drag.draggingKey,
    draggingZone: drag.draggingZone,
    draggingProjectId: drag.draggingProjectId,
    draggingSourceGroup: drag.draggingSourceGroup,
    dropSlot: drag.dropSlot,
    dropTargetGroup: drag.dropTargetGroup,
    dragStateRef: drag.dragStateRef,
    suppressClickRef: drag.suppressClickRef,
    startZonePointerDrag: drag.startZonePointerDrag,
    viewPrefs: state.viewPrefs,
    dragGuard: state.dragGuard,
    onToggleParentCollapsed: state.toggleParentCollapsed,
  };
}

function useSidebarController(props: SidebarProps) {
  const projects = props.projects ?? [];
  const archivedTopics = props.archivedTopics ?? [];
  const agents = props.agents ?? [];
  const chatViewActive = props.chatViewActive ?? true;
  const newTopicActive = props.newTopicActive ?? false;
  const manuallyUnreadTopicId = props.manuallyUnreadTopicId ?? null;
  const { resolvedLocale, L } = useI18n();

  const [ctxMenu, setCtxMenu] = useState<TopicContextMenuState | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pinnedSectionRef = useRef<HTMLDivElement | null>(null);
  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const onReorderTopicsRef = useRef<((orderedMainIds: string[]) => void) | undefined>(undefined);

  const isTopicSelectionAllowed = !newTopicActive && chatViewActive;
  const companionTopicId = props.companion?.config.topicId || props.companionTopic?.id || "";

  const state = useSidebarState({
    projects,
    topics: props.topics,
    archivedTopics,
    archivedTopicsCount: props.archivedTopicsCount,
    agents,
    activeTopicId: props.activeTopicId,
    isTopicSelectionAllowed,
    manuallyUnreadTopicId,
    companionTopicId,
  });
  const onEnsureArchivedTopics = props.onEnsureArchivedTopics;
  useEffect(() => {
    if (state.archivedOnly) {
      onEnsureArchivedTopics?.();
    }
  }, [state.archivedOnly, onEnsureArchivedTopics]);
  const drag = useSidebarDrag(listRef);
  const rename = useSidebarRename(props.onRenameTopic);
  const { filterOpen, setFilterOpen, popPos } = useSidebarViewMenu({
    sidebarRef,
    listRef,
    filterBtnRef,
    popRef,
    width: props.width,
    filter: state.filter,
    filterProjectsCount: state.filterProjects.length,
    agentsCount: agents.length,
  });
  const feedback = useSidebarFeedback({
    onTogglePin: props.onTogglePin,
    onReorderTopics: props.onReorderTopics,
    listRef,
    pinnedSectionRef,
    L,
  });
  onReorderTopicsRef.current = props.onReorderTopics ? feedback.handleReorderSafe : undefined;

  useScrollActiveTopicIntoView({
    listRef,
    activeTopicId: props.activeTopicId,
    isTopicSelectionAllowed,
    useProjectGroups: state.useProjectGroups,
    activePinned: state.activePinned,
    collapsedProjectIds: state.collapsedProjectIds,
    collapsedParentIds: state.collapsedParentIds,
    folderDisplayLimits: state.folderDisplayLimits,
  });

  const openTopicContextMenuAt = useCallback(
    (topic: Topic, x: number, y: number, returnFocusEl?: HTMLElement | null) => {
      setCtxMenu({ topic, x, y, returnFocusEl: returnFocusEl ?? null });
    },
    [],
  );
  const openTopicContextMenu = useCallback(
    (e: React.MouseEvent, topic: Topic) => {
      e.preventDefault();
      e.stopPropagation();
      openTopicContextMenuAt(topic, e.clientX, e.clientY, e.currentTarget as HTMLElement);
    },
    [openTopicContextMenuAt],
  );
  const closeTopicContextMenu = useCallback(() => setCtxMenu(null), []);

  const manual = useTopicGroups(
    state.mainList,
    state.pool,
    projects,
    state.projectGroups,
    {
      agents,
      topics: props.topics.filter((x) => x.id !== companionTopicId),
      onOpenMemberSettings: props.onOpenMemberSettings,
    },
    props.onGroupsChanged,
    (id) => (props.onNewTopicWithProject ? props.onNewTopicWithProject(id) : props.onNewTopic()),
    state.expandProjectSection,
    props.onDeleteProject,
    props.onMarkTopicsRead,
  );
  useSidebarScrollGutter(sidebarRef, listRef, props.width, !manual.batchList);

  const handleNotifyManualSortNeeded = useCallback(() => {
    const label = getSortLabel(state.viewPrefs.sortBy, resolvedLocale);
    feedback.showCtxToast(
      L(`当前按「${label}」排序，切为手动排序可调组内顺序`, `Sorted by "${label}". Switch to manual order to reorder.`),
      false,
      { label: L("切到手动排序", "Use manual order"), onClick: () => state.handleChangeSortBy("manual") },
    );
  }, [state.viewPrefs.sortBy, state.handleChangeSortBy, resolvedLocale, feedback.showCtxToast, L]);

  const rowCtx = buildSidebarRowContext({
    activeTopicId: props.activeTopicId,
    isTopicSelectionAllowed,
    manuallyUnreadTopicId,
    ctxMenuTopicId: ctxMenu?.topic.id ?? null,
    activeScheduleTopicIds: props.activeScheduleTopicIds,
    topicPendingCounts: props.topicPendingCounts,
    rename,
    drag,
    onReorderTopics: props.onReorderTopics ? feedback.handleReorderSafe : undefined,
    onReorderTopicsRef,
    onMoveTopicToGroup: manual.moveTopicToGroup,
    onNotifyManualSortNeeded: handleNotifyManualSortNeeded,
    state,
    onSelectTopic: props.onSelectTopic,
    onOpenContextMenu: openTopicContextMenu,
    onOpenContextMenuAt: openTopicContextMenuAt,
    onTogglePin: feedback.handleTogglePinSafe,
    onUnarchiveTopic: props.onUnarchiveTopic,
  });

  return {
    sidebarRef,
    listRef,
    pinnedSectionRef,
    filterBtnRef,
    popRef,
    isTopicSelectionAllowed,
    companionTopicId,
    state,
    rename,
    filterOpen,
    setFilterOpen,
    popPos,
    feedback,
    ctxMenu,
    closeTopicContextMenu,
    manual,
    rowCtx,
  };
}

export function resolveContextMenuTopic(
  menu: TopicContextMenuState | null, topicsById: ReadonlyMap<string, Topic>, archivedTopics: Topic[],
) {
  if (!menu) return undefined;
  const { id, archived } = menu.topic;
  // An archive or restore invalidates actions from the previous list.
  const current = archived ? archivedTopics.find((t) => t.id === id) : topicsById.get(id);
  return current && !!current.archived === !!archived ? current : undefined;
}

export function Sidebar(props: SidebarProps) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, isEn, t, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
  const ctrl = useSidebarController(props);
  const [projectTarget, setProjectTarget] = useState<TopicContextMenuState | null>(null);

  const archivedTopics = props.archivedTopics ?? [];
  const agents = props.agents ?? [];
  const chatViewActive = props.chatViewActive ?? true;
  const newTopicActive = props.newTopicActive ?? false;
  const inboxActive = props.inboxActive ?? false;
  const inboxPendingCount = props.inboxPendingCount ?? 0;
  const companion = props.companion ?? null;
  const companionTopic = props.companionTopic ?? null;
  const notificationsMuted = props.notificationsMuted ?? false;
  const manuallyUnreadTopicId = props.manuallyUnreadTopicId ?? null;
  const hideTopSearchBar = props.hideTopSearchBar ?? false;
  const newTopicButtonPosition =
    props.newTopicButtonPosition ?? DEFAULT_NEW_TOPIC_BUTTON_POSITION;
  const topicsById = useMemo(() => new Map(props.topics.map((tp) => [tp.id, tp])), [props.topics]);
  const { ctxMenu, closeTopicContextMenu, sidebarRef } = ctrl;
  const menuTopic = resolveContextMenuTopic(ctxMenu, topicsById, archivedTopics);
  useLayoutEffect(() => {
    if (!ctxMenu || menuTopic) return;
    closeTopicContextMenu();
    if (sidebarRef.current) restoreTopicProjectFocus(sidebarRef.current, ctxMenu.topic.id, ctxMenu.returnFocusEl);
  }, [ctxMenu, menuTopic, closeTopicContextMenu, sidebarRef]);
  const projectTopic = projectTarget && topicsById.get(projectTarget.topic.id);
  const previousTarget = useRef<TopicContextMenuState | null>(null);
  useLayoutEffect(() => {
    const previous = previousTarget.current;
    previousTarget.current = projectTarget;
    // A move can remount the row. Wait for the new sidebar DOM, including on automatic close.
    if (!projectTarget && previous && ctrl.sidebarRef.current) {
      restoreTopicProjectFocus(ctrl.sidebarRef.current, previous.topic.id, previous.returnFocusEl);
    }
  }, [projectTarget, ctrl.sidebarRef]);
  useEffect(() => {
    if (projectTarget && (!projectTopic || projectTopic.archived)) setProjectTarget(null);
  }, [projectTarget, projectTopic]);
  const catGroups = props.catGroups ?? [];
  const friendTopics = useMemo(
    () => props.topics.filter((tp) => !tp.archived && isFriendTopic(tp)),
    [props.topics],
  );
  const friendsByDeviceId = useMemo(
    () => new Map((props.friends ?? []).map((f) => [f.deviceId, f])),
    [props.friends],
  );

  const onSearchQueryChange = props.onSearchQueryChange;
  useEffect(() => {
    onSearchQueryChange?.(ctrl.state.query);
  }, [ctrl.state.query, onSearchQueryChange]);

  const handleJumpToPinned = useCallback(
    (targetTopicId?: string) => {
      ctrl.state.expandSection("pinned");
      window.requestAnimationFrame(() => ctrl.feedback.scrollToPinnedTopic(targetTopicId));
    },
    [ctrl.state.expandSection, ctrl.feedback.scrollToPinnedTopic],
  );

  return (
    <aside
      className="sidebar"
      ref={ctrl.sidebarRef}
      style={props.width !== undefined ? { width: props.width } : undefined}
    >
      {!hideTopSearchBar && (
        <SidebarSearchStrip
          query={ctrl.state.query}
          onQueryChange={ctrl.state.setQuery}
          onOpenSearch={props.onOpenSearch}
          notificationsMuted={notificationsMuted}
          onToggleMute={props.onToggleMute}
        />
      )}
      {newTopicButtonPosition === "top" && (
        <SidebarNewTopicAction
          wrapperClassName="sb-top-action"
          newTopicActive={newTopicActive}
          label={t("nav.newTopic")}
          onNewTopic={props.onNewTopic}
        />
      )}
      <SidebarTopNav
        agents={agents}
        companion={companion}
        companionTopic={companionTopic}
        companionTopicId={ctrl.companionTopicId}
        activeTopicId={props.activeTopicId}
        isTopicSelectionAllowed={ctrl.isTopicSelectionAllowed}
        inboxActive={inboxActive}
        inboxPendingCount={inboxPendingCount}
        inboxButtonRef={props.inboxButtonRef}
        onOpenCompanion={props.onOpenCompanion}
        onOpenMemberSettings={props.onOpenMemberSettings}
        onToggleInbox={props.onToggleInbox}
        isEn={isEn}
        t={t}
        L={L}
      />
      <SidebarTopicListArea
        catGroupsSection={
          props.onOpenCreateGroup ? (
            <SidebarCatGroupsSection
              groups={catGroups}
              hubAvailable={props.catGroupsHubAvailable ?? true}
              friendTopics={friendTopics}
              friendsByDeviceId={friendsByDeviceId}
              topicsById={topicsById}
              topicPendingCounts={props.topicPendingCounts}
              activeTopicId={props.activeTopicId}
              isTopicSelectionAllowed={ctrl.isTopicSelectionAllowed}
              collapsed={ctrl.state.sectionCollapsed.groups}
              onToggleCollapsed={() => ctrl.state.toggleSectionCollapsed("groups")}
              onSelectTopic={props.onSelectTopic}
              onOpenTopicContextMenu={ctrl.rowCtx.onOpenContextMenu}
              onOpenCreateGroup={props.onOpenCreateGroup}
            />
          ) : null
        }
        state={ctrl.state}
        topicsCount={props.topics.length}
        archivedTopicsCount={props.archivedTopicsCount ?? archivedTopics.length}
        archivedTopicsLoading={Boolean(props.archivedTopicsLoading)}
        emptyTopicsLabel={styleCopy.emptyTopicsLabel}
        canReorderTopics={Boolean(props.onReorderTopics)}
        listRef={ctrl.listRef}
        pinnedSectionRef={ctrl.pinnedSectionRef}
        filterBtnRef={ctrl.filterBtnRef}
        filterOpen={ctrl.filterOpen}
        setFilterOpen={ctrl.setFilterOpen}
        onNewTopicWithProject={props.onNewTopicWithProject}
        onOpenSearch={props.onOpenSearch}
        onJumpToPinned={handleJumpToPinned}
        manual={ctrl.manual}
        rowCtx={ctrl.rowCtx}
      />
      {newTopicButtonPosition === "bottom" && (
        <div className="sb-footer">
          <button
            type="button"
            className={`sb-new-topic-btn${newTopicActive ? " is-active" : ""}`}
            title={t("nav.newTopic")}
            onClick={props.onNewTopic}
          >
            <Plus size={15} strokeWidth={2} />
            <span>{t("nav.newTopic")}</span>
          </button>
        </div>
      )}
      {projectTarget && projectTopic && !projectTopic.archived && (
        <TopicProjectDialog
          key={projectTopic.id} topic={projectTopic} projects={props.projects ?? []}
          hasFamily={!!projectTopic.sourceTopicId || props.topics.some((t) => t.sourceTopicId === projectTopic.id)}
          onSave={props.onSetPrimaryProject}
          onRegisterProjectPath={props.onRegisterProjectPath}
          onClose={(saved) => {
            if (saved) {
              const title = getTopicDisplayTitle(projectTopic.title, L);
              ctrl.feedback.showCtxToast(L(`已将「${title}」的主项目设为「${saved.name}」`, `Set “${saved.name}” as the primary project for “${title}”.`));
            }
            setProjectTarget(null);
          }}
        />
      )}
      <SidebarOverlays
        onChooseProject={setProjectTarget}
        filterOpen={ctrl.filterOpen}
        popRef={ctrl.popRef}
        popPos={ctrl.popPos}
        state={ctrl.state}
        agents={agents}
        manualContext={ctrl.manual.context}
        ctxMenu={menuTopic ? ctxMenu : null}
        ctxMenuTopic={menuTopic}
        activeTopicId={props.activeTopicId}
        chatViewActive={chatViewActive}
        newTopicActive={newTopicActive}
        manuallyUnreadTopicId={manuallyUnreadTopicId}
        onInsertTopicRef={props.onInsertTopicRef}
        onCloseContextMenu={ctrl.closeTopicContextMenu}
        onTogglePin={ctrl.feedback.handleTogglePinSafe}
        onStartRename={ctrl.rename.startRenameTopic}
        onSpawnSubtopic={props.onSpawnSubtopic}
        onDetachTopic={props.onDetachTopic}
        onMarkTopicUnread={props.onMarkTopicUnread}
        onMarkTopicRead={props.onMarkTopicRead}
        onArchiveTopic={props.onArchiveTopic}
        onUnarchiveTopic={props.onUnarchiveTopic}
        onDeleteTopic={props.onDeleteTopic}
        onNotify={ctrl.feedback.showCtxToast}
      />
    </aside>
  );
}
