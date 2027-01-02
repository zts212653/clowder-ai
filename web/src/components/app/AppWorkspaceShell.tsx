import React, { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from "react";
import { NavRail } from "../NavRail";

const NewTopicDraft = lazy(() =>
  import("../NewTopicDraft").then((m) => ({ default: m.NewTopicDraft })),
);
import { DockPane } from "../../ui/DockPane";
import { PaneResizer, usePersistedPaneWidth } from "../../ui/PaneResizer";
import { Sidebar } from "../Sidebar";
import { SidebarToggle } from "../SidebarToggle";
import type { LocateSidebarTopic } from "../../lib/sidebarView";
import { AppModals } from "./AppModals";
import { AppSecondaryView, type AppSecondaryNav } from "./AppSecondaryView";
import { WorkspaceFrame } from "./WorkspaceFrame";
import { TopicWorkbenchPane } from "./TopicWorkbenchPane";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import { useFriendChatOpener } from "../../hooks/useFriendChatOpener";
import { useLocateTopic } from "../../hooks/useLocateTopic";
import type { PreferredSocialThreadHint } from "../../hooks/useSocialThreadPane";
import type { DesktopMultiHostState } from "../../hooks/useDesktopMultiHost";
import type { useDesktopWindowAndBadges } from "../../hooks/useDesktopWindowAndBadges";
import { createTopicPinMuteHandlers, type useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicStream } from "../../hooks/useTopicStream";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { useTopicWorktrees } from "../../hooks/useTopicWorktrees";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import { api, isCompanionDailyTopic, isSocialChatTopic, type Approval, type Topic, type Work } from "../../lib/api";
import { loopDraftText } from "../../lib/loopDraft";
import {
  EMPTY_DRAFT,
  draftForCreatedTopic,
  getTopicDraft,
  insertDraftInlineTokens,
  newTopicDraftKey,
  recoverFailedSend,
  reportTopicRefreshFailure,
  updateTopicDraft,
} from "../../lib/draftStore";
import { forgetSentDraft } from "../../lib/navHistory";
import { relayClient } from "../../lib/relayClient";
import { SIDEBAR_WIDTH_SPEC, SOCIAL_RAIL_WIDTH_SPEC, writeSavedPaneWidth } from "../../lib/paneWidth";
import {
  SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX,
  getSocialRailMaxWidth,
  shouldCollapseSocialRailForThread,
} from "../../lib/socialThreadPane";
import { buildTopicDeepLink } from "../../lib/topicLink";

export interface AppWorkspaceShellProps {
  nav: AppSecondaryNav & {
    chatViewActive: boolean;
    worksOpen: boolean;
    libraryCount: number;
    friendsHasAttention: boolean;
    inboxOpen: boolean;
    setInboxOpen: React.Dispatch<React.SetStateAction<boolean>>;
    inboxButtonRef: React.RefObject<HTMLButtonElement | null>;
    activeInboxKey: string | null;
    setActiveInboxKey: (key: string) => void;
    setActiveTopicId: (id: string | null) => void;
    reportChatCanvasMounted: (topicId: string | null, expectedPrevId?: string) => void;
    setCreatingNewTopic: (v: boolean) => void;
    loopDraftKey?: string;
    newTopicFocusTick: number;
    newTopicPresetProject: { projectId: string | null; tick: number } | null;
    resolvingTopic: boolean;
    showDraftCanvas: boolean;
    cliUpdatableCount: number;
    customDesktopTitlebar: boolean;
    openLibraryView: () => void;
    openUsageView: () => void;
    openDataView: () => void;
    openSchedulesView: () => void;
    openFriendsView: () => void;
    openPluginSlot: (slotKey: string) => void;
    returnToChatView: () => void;
    toggleInboxDrawer: () => void;
    startNewTopic: (projectId?: string | null, loop?: string) => void;
  };
  activeTopic: Topic | null;
  activeTopicWorks: Work[];
  approvalsById: Map<string, Approval>;
  onMigrationStarted: (topic: Topic) => void;
  onOpenTopic: (topicId: string) => void;
  workspace: ReturnType<typeof useWorkspaceData>;
  displayTopics: Topic[];
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  stream: ReturnType<typeof useTopicStream>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  actions: ReturnType<typeof useTopicActions>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
  multiHost: DesktopMultiHostState;
  inboxPendingCount: number;
  topHostSwitcher?: React.ReactNode;
}

type SidebarSlotProps = Pick<
  AppWorkspaceShellProps,
  "nav" | "workspace" | "displayTopics" | "prefs" | "modals" | "extras" | "actions" | "windowState" | "inboxPendingCount" | "topHostSwitcher"
> & {
  onOpenCompanion: () => void;
  onTogglePin: (t: Topic) => Promise<void>;
  onToggleMuteTopic: (t: Topic) => Promise<void>;
  onOpenFriendChat: (deviceId: string, sourceTopicId?: string) => Promise<boolean>;
  locateTopicRef: React.MutableRefObject<LocateSidebarTopic | null>;
};

async function openCompanionTopic(
  extras: AppWorkspaceShellProps["extras"],
  workspace: AppWorkspaceShellProps["workspace"],
  nav: Pick<AppWorkspaceShellProps["nav"], "openTopicById">,
  promptText?: string,
) {
  let snap = extras.companion;
  if (!snap || !snap.config.topicId) {
    try {
      snap = await api.getCompanion();
      extras.setCompanion(snap);
    } catch {
      return;
    }
  }
  const tid = snap.config.topicId;
  if (!tid) return;
  if (!workspace.topics.some((t) => t.id === tid)) await workspace.refreshTopics();
  if (promptText !== undefined) {
    updateTopicDraft(tid, (prev) => ({ ...prev, text: promptText }));
  }
  nav.openTopicById(tid);
}

function AppSidebarSlot({
  nav,
  workspace,
  displayTopics,
  prefs,
  modals,
  extras,
  actions,
  windowState,
  inboxPendingCount,
  topHostSwitcher,
  onOpenCompanion,
  onTogglePin,
  onToggleMuteTopic,
  onOpenFriendChat,
  locateTopicRef,
}: SidebarSlotProps) {
  const companionTopic = extras.companion?.config.topicId
    ? workspace.topics.find((t) => t.id === extras.companion?.config.topicId) ?? null
    : null;

  return (
    <>
      <DockPane open={!prefs.sidebarCollapsed} side="left" size={prefs.effectiveSidebarWidth} keepMounted>
        <Sidebar
          onOpenMemberSettings={modals.openMemberSettings}
          onGroupsChanged={workspace.applyGroups}
          onSetPrimaryProject={actions.handleSetTopicPrimaryProject}
          onRegisterProjectPath={actions.handleRegisterProjectPath}
          projects={workspace.projects}
          unassignedTopicGroups={workspace.unassignedTopicGroups}
          width={prefs.effectiveSidebarWidth}
          hidden={prefs.sidebarCollapsed}
          topics={displayTopics}
          archivedTopics={workspace.archivedTopics}
          archivedTopicsCount={workspace.archivedTopicsCount}
          archivedTopicsLoading={workspace.archivedTopicsLoading}
          onEnsureArchivedTopics={workspace.ensureArchivedTopicsLoaded}
          agents={workspace.agents}
          activeTopicId={nav.activeTopicId}
          chatViewActive={nav.chatViewActive}
          newTopicActive={nav.showDraftCanvas}
          inboxActive={nav.inboxOpen}
          inboxPendingCount={inboxPendingCount}
          inboxButtonRef={nav.inboxButtonRef}
          companion={extras.companion}
          companionTopic={companionTopic}
          onOpenCompanion={onOpenCompanion}
          friends={extras.friendsSnapshot?.friends}
          onOpenFriendChat={onOpenFriendChat}
          topicPendingCounts={windowState.topicPendingCounts}
          activeScheduleTopicIds={workspace.activeScheduleTopicIds}
          notificationsMuted={prefs.notificationPrefs.muted}
          onToggleMute={() => prefs.setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))}
          hideTopSearchBar={nav.customDesktopTitlebar}
          topHostSwitcher={topHostSwitcher}
          newTopicButtonPosition={prefs.newTopicButtonPosition}
          onSelectTopic={nav.openTopicById}
          onToggleInbox={nav.toggleInboxDrawer}
          onNewTopic={() => nav.startNewTopic()}
          onTogglePin={onTogglePin}
          onToggleMuteTopic={onToggleMuteTopic}
          locateTopicRef={locateTopicRef}
          onRenameTopic={async (t, nextTitle) => {
            const trimmed = nextTitle.trim();
            if (!trimmed) return;
            workspace.updateKnownTopic(await api.updateTopic(t.id, { title: trimmed }));
          }}
          onInsertTopicRef={(t) => {
            const targetDraftKey = nav.showDraftCanvas
              ? nav.loopDraftKey ?? newTopicDraftKey(relayClient.getActiveHostId())
              : nav.activeTopicId;
            if (targetDraftKey) insertDraftInlineTokens(targetDraftKey, [buildTopicDeepLink(t.id)]);
          }}
          onMarkTopicUnread={(t) => void workspace.handleMarkTopicUnread(t)}
          onMarkTopicRead={(t) => void workspace.handleMarkTopicRead(t)}
          onMarkTopicsRead={(ids) => workspace.handleMarkTopicsRead(ids)}
          manuallyUnreadTopicId={workspace.manuallyUnreadTopicId}
          onReorderTopics={actions.handleReorderTopics}
          onArchiveTopic={(t) => void actions.handleArchiveTopic(t)}
          onUnarchiveTopic={(t) => void actions.handleUnarchiveTopic(t.id)}
          onDeleteTopic={(t) => void actions.handleDeleteTopicPermanently(t.id)}
          onSpawnSubtopic={(src) => void actions.handleSpawnSubtopic(src)}
          onDetachTopic={(t) => void actions.handleDetachTopic(t)}
          onNewTopicWithProject={nav.startNewTopic}
          onDeleteProject={actions.handleDeleteProject}
          onOpenSearch={modals.openSearch}
          onSearchQueryChange={modals.setSidebarQuery}
        />
      </DockPane>

      {!prefs.sidebarCollapsed && (
        <PaneResizer
          side="left"
          variant="gutter"
          width={prefs.effectiveSidebarWidth}
          defaultWidth={SIDEBAR_WIDTH_SPEC.defaultWidth}
          minWidth={SIDEBAR_WIDTH_SPEC.minWidth}
          maxWidth={prefs.sidebarMaxWidth}
          label={prefs.i18nCtxValue.L("调整侧边栏宽度", "Resize sidebar")}
          onChange={(next) => {
            nav.setInboxOpen(false);
            prefs.setSidebarWidthPref(next);
          }}
          onCommit={(finalWidth) => prefs.setSidebarWidthPref(writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, finalWidth))}
          onReset={() => prefs.setSidebarWidthPref(writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, SIDEBAR_WIDTH_SPEC.defaultWidth))}
        />
      )}
    </>
  );
}

function AppNavRailSlot({
  nav,
  workspace,
  prefs,
  modals,
  extras,
  multiHost,
  inboxPendingCount,
  onLocateTopic,
}: Pick<AppWorkspaceShellProps, "nav" | "workspace" | "prefs" | "modals" | "extras" | "multiHost" | "inboxPendingCount"> & {
  onLocateTopic?: () => void;
}) {
  const toggleView = (active: boolean, open: () => void) =>
    active ? nav.returnToChatView() : open();

  return (
    <NavRail
      sidebarCollapsed={prefs.sidebarCollapsed}
      workspaceActive={nav.chatViewActive}
      workspaceAttentionCount={inboxPendingCount}
      worksActive={nav.worksOpen}
      worksCount={workspace.works.length}
      libraryActive={nav.libraryOpen}
      libraryCount={nav.libraryCount}
      usageActive={nav.usageOpen}
      dataActive={nav.dataOpen}
      dataCount={extras.commonsTableCount}
      dataLivePulse={extras.commonsJustUpdated}
      schedulesActive={nav.schedulesOpen}
      schedulesCount={workspace.schedulesActiveCount}
      schedulesRunning={workspace.schedulesRunning}
      schedulesErrorCount={workspace.schedulesErrorCount}
      friendsActive={nav.friendsOpen}
      friendsCount={extras.friendsSnapshot?.friends.length ?? 0}
      friendsOnlineCount={extras.friendsOnlineCount}
      friendsPendingCount={extras.friendsSnapshot?.incomingRequests?.length ?? 0}
      friendsUnreadCount={nav.friendsUnreadCount}
      friendsHasAttention={nav.friendsHasAttention}
      activePluginKey={nav.activeSidebarSlot?.key ?? null}
      settingsOpen={modals.settingsOpen}
      cliUpdatableCount={multiHost.isRestrictedRemote ? 0 : nav.cliUpdatableCount}
      onOpenWorkspace={nav.returnToChatView}
      onOpenWorks={() => toggleView(nav.worksOpen, () => nav.openWorkLibrary(null, null))}
      onOpenLibrary={
        multiHost.isRestrictedRemote ? undefined : () => toggleView(nav.libraryOpen, nav.openLibraryView)
      }
      onOpenUsage={() => toggleView(nav.usageOpen, nav.openUsageView)}
      onOpenData={() => toggleView(nav.dataOpen, nav.openDataView)}
      onOpenSchedules={() => toggleView(nav.schedulesOpen, nav.openSchedulesView)}
      onOpenFriends={nav.openFriendsView}
      onOpenPluginSlot={(slot) =>
        toggleView(nav.activeSidebarSlot?.key === slot.key, () => nav.openPluginSlot(slot.key))
      }
      onLocateTopic={onLocateTopic}
      onOpenSettings={() => {
        if (multiHost.isRestrictedRemote) {
          multiHost.openLocalDevicesSettings(() => modals.openSettingsTab("devices"));
          return;
        }
        modals.openSettingsTab("general");
      }}
    />
  );
}

function AppNewTopicDraftSlot({
  nav,
  workspace,
  modals,
  extras,
  actions,
}: Pick<
  AppWorkspaceShellProps,
  "nav" | "workspace" | "modals" | "extras" | "actions"
>) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return (
    <Suspense fallback={null}>
      <NewTopicDraft
        loopDraftKey={nav.loopDraftKey}
      projects={workspace.projects}
      agents={workspace.agents}
      harnesses={extras.harnesses}
      harnessesError={extras.harnessesError}
      onRefreshHarnesses={extras.refreshHarnesses}
      topics={workspace.topics}
      works={workspace.works}
      companionGreeting={extras.companion?.config.greeting ?? null}
      onClearGreeting={async () => {
        extras.setCompanion(await api.clearCompanionGreeting());
      }}
      focusTick={nav.newTopicFocusTick}
      presetProject={nav.newTopicPresetProject}
      onRegisterProjectPath={actions.handleRegisterProjectPath}
      onDeleteProject={actions.handleDeleteProject}
      onAgentsChanged={workspace.refreshAgents}
      onOpenMemberSettings={() => modals.openSettingsTab("members")}
      onOpenMemberTemplates={modals.openMemberTemplates}
      onOpenSettingsTab={modals.openSettingsTab}
      onRequestHarnessLogin={modals.setLoginRequest}
      onOpenWork={nav.openWorkLibrary}
      onOpenWorks={() => nav.openWorkLibrary(null, null)}
      onCreateAndSend={async ({
        title, projectId, leadAgentId, loop, agentEfforts, firstMessage, attachmentIds, snapshot,
      }) => {
        const created = await api.createTopic({
          title: title || "", leadAgentId, ...loop,
          projectIds: projectId ? [projectId] : [], agentEfforts,
        });
        try {
          await api.postMessage(created.id, firstMessage, { attachmentIds });
        } catch (error) {
          recoverFailedSend(created.id, draftForCreatedTopic(created.id, snapshot), error);
        }
        workspace.updateKnownTopic(created);
        forgetSentDraft(nav.loopDraftKey, mounted.current);
        if (mounted.current) {
          nav.setCreatingNewTopic(false);
          nav.setActiveTopicId(created.id);
        }
        void workspace.refreshTopics(error => reportTopicRefreshFailure(created.id, error));
      }}
      />
    </Suspense>
  );
}

export function AppWorkspaceShell(props: AppWorkspaceShellProps) {
  const {
    nav, activeTopic, activeTopicWorks, approvalsById, onMigrationStarted, onOpenTopic,
    workspace, displayTopics, prefs, modals, extras, workbench, stream, worktrees, actions, windowState,
    multiHost, inboxPendingCount, topHostSwitcher,
  } = props;
  const hasSecondaryView = Boolean(
    nav.activeSidebarSlot || nav.friendsOpen || nav.schedulesOpen ||
    nav.dataOpen || nav.usageOpen || nav.libraryOpen || nav.worksOpen,
  );
  const sidebarLocateRef = useRef<LocateSidebarTopic | null>(null);
  const [socialThreadOpen, setSocialThreadOpen] = useState(false);
  const [narrowSocialRailOpen, setNarrowSocialRailOpen] = useState(false);
  useEffect(() => {
    if (!nav.friendsOpen || !socialThreadOpen) setNarrowSocialRailOpen(false);
  }, [nav.friendsOpen, socialThreadOpen]);
  const hideSocialRail =
    nav.friendsOpen &&
    nav.friendsSubTab === "chats" &&
    shouldCollapseSocialRailForThread(prefs.viewportWidth, socialThreadOpen, narrowSocialRailOpen);
  const showSocialRailToggle =
    nav.friendsOpen &&
    nav.friendsSubTab === "chats" &&
    socialThreadOpen &&
    prefs.viewportWidth <= SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX;
  const socialRailMaxWidth = getSocialRailMaxWidth(prefs.viewportWidth, socialThreadOpen);
  const socialRail = usePersistedPaneWidth(SOCIAL_RAIL_WIDTH_SPEC, socialRailMaxWidth);
  const { L } = prefs.i18nCtxValue;
  const locateInSidebar: LocateSidebarTopic = (topic, mode) => {
    if (prefs.sidebarCollapsed) prefs.setSidebarCollapsed(false);
    sidebarLocateRef.current?.(topic, mode);
  };
  const topicWithRow =
    nav.chatViewActive && !nav.showDraftCanvas && !isSocialChatTopic(activeTopic) &&
    !isCompanionDailyTopic(activeTopic, extras.companion?.config.topicId)
      ? activeTopic
      : null;
  const onLocateTopic = useLocateTopic({
    topic: topicWithRow, workspace, prefs, locate: (topic) => locateInSidebar(topic, "exact"),
  });
  const [preferredThreadHint, setPreferredThreadHint] = useState<PreferredSocialThreadHint | null>(null);
  const threadHintSeqRef = useRef(0);
  const { openFriendChat, openingDeviceId: openingFriendDeviceId } = useFriendChatOpener({
    L,
    onOpened: async (tp, _requestHostId, isCurrent, sourceTopicId) => {
      workspace.updateKnownTopic(tp);
      await Promise.allSettled([workspace.refreshTopics(), extras.refreshGroups()]);
      if (!isCurrent()) return;
      if (sourceTopicId) {
        setPreferredThreadHint({ socialTopicId: tp.id, threadTopicId: sourceTopicId, seq: ++threadHintSeqRef.current });
      }
      nav.openTopicById(tp.id, tp);
    },
  });
  const { handleTogglePin, handleToggleMuteTopic } = createTopicPinMuteHandlers({
    updateKnownTopic: workspace.updateKnownTopic,
    refreshTopics: workspace.refreshTopics,
    locateInSidebar,
    L,
  });

  const renderTopicPane = (topic: Topic) => (
    <TopicWorkbenchPane
      onNewTopicFromLoop={(loop) => {
        const key = newTopicDraftKey(relayClient.getActiveHostId()) + ":loop:" + loop.id;
        if (getTopicDraft(key) === EMPTY_DRAFT) {
          updateTopicDraft(key, { text: loopDraftText(loop), attachments: [] });
        }
        nav.startNewTopic(undefined, key);
      }}
      activeTopic={topic}
      activeTopicWorks={activeTopicWorks}
      approvalsById={approvalsById}
      workspace={workspace}
      prefs={prefs}
      modals={modals}
      extras={extras}
      workbench={workbench}
      stream={stream}
      worktrees={worktrees}
      actions={actions}
      openTopicById={nav.openTopicById}
      openWorkLibrary={nav.openWorkLibrary}
      onOpenTopic={onOpenTopic}
      onTogglePin={handleTogglePin}
      onToggleMute={handleToggleMuteTopic}
      onOpenSchedules={nav.openSchedulesView}
      openingFriendDeviceId={openingFriendDeviceId}
      onOpenFriendChat={openFriendChat}
      preferredSocialThreadHint={preferredThreadHint}
      onChatCanvasMounted={nav.reportChatCanvasMounted}
      windowFocused={windowState.windowFocused}
      socialRailVisible={!hideSocialRail}
      socialRailWidth={socialRail.width}
      showSocialRailToggle={showSocialRailToggle}
      onToggleSocialRail={() => setNarrowSocialRailOpen((v) => !v)}
      onSocialThreadOpenChange={setSocialThreadOpen}
    />
  );

  const socialChatSlot =
    nav.friendsOpen && nav.friendsSubTab === "chats" && activeTopic && isSocialChatTopic(activeTopic)
      ? renderTopicPane(activeTopic)
      : null;

  return (
    <WorkspaceFrame className="app-shell">
      <AppNavRailSlot {...props} onLocateTopic={onLocateTopic} />

      {!nav.friendsOpen && (
        <AppSidebarSlot
          nav={nav}
          workspace={workspace}
          displayTopics={displayTopics}
          prefs={prefs}
          modals={modals}
          extras={extras}
          actions={actions}
          windowState={windowState}
          inboxPendingCount={inboxPendingCount}
          topHostSwitcher={topHostSwitcher}
          onOpenCompanion={() => void openCompanionTopic(extras, workspace, nav)}
          onTogglePin={handleTogglePin}
          onToggleMuteTopic={handleToggleMuteTopic}
          onOpenFriendChat={openFriendChat}
          locateTopicRef={sidebarLocateRef}
        />
      )}

      <main
        className="main-island"
        style={{ "--reading-pref": prefs.readingWidth + "px" } as React.CSSProperties}
      >
        {!nav.customDesktopTitlebar && <SidebarToggle prefs={prefs} onNewTopic={() => nav.startNewTopic()} />}
        {hasSecondaryView ? (
          <AppSecondaryView
            nav={nav}
            workspace={workspace}
            modals={modals}
            extras={extras}
            workbench={workbench}
            actions={actions}
            socialChatSlot={socialChatSlot}
            hideSocialRail={hideSocialRail}
            socialRail={socialRail}
            onSocialChatSelected={() => setNarrowSocialRailOpen(false)}
            onTogglePin={handleTogglePin}
            onToggleMuteTopic={handleToggleMuteTopic}
            openingFriendDeviceId={openingFriendDeviceId}
            onOpenFriendChat={openFriendChat}
            onScoutInCompanion={(promptText) => openCompanionTopic(extras, workspace, nav, promptText)}
          />
        ) : nav.resolvingTopic ? null : !nav.showDraftCanvas && activeTopic && !isSocialChatTopic(activeTopic) ? (
          renderTopicPane(activeTopic)
        ) : (
          <AppNewTopicDraftSlot
            key={nav.loopDraftKey}
            nav={nav}
            workspace={workspace}
            modals={modals}
            extras={extras}
            actions={actions}
          />
        )}
      </main>

      <AppModals
        inboxOpen={nav.inboxOpen}
        onCloseInbox={() => nav.setInboxOpen(false)}
        activeTopicId={nav.activeTopicId}
        activeInboxKey={nav.activeInboxKey}
        onSetActiveInboxKey={nav.setActiveInboxKey}
        inboxButtonRef={nav.inboxButtonRef}
        customDesktopTitlebar={nav.customDesktopTitlebar}
        openTopicById={nav.openTopicById}
        usageActive={nav.usageOpen}
        openUsageView={nav.openUsageView}
        openWorkLibrary={nav.openWorkLibrary}
        onMigrationStarted={onMigrationStarted}
        workspace={workspace}
        prefs={prefs}
        modals={modals}
        extras={extras}
        workbench={workbench}
        actions={actions}
        windowState={windowState}
        multiHost={multiHost}
      />
    </WorkspaceFrame>
  );
}
