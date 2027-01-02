import React, { Suspense, lazy } from "react";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import type { Topic } from "../../lib/api";
import type { SidebarSocialItem } from "../../lib/sidebarCatGroups";
import type { SocialHubTab } from "../../lib/socialPlaza";
import type { usePersistedPaneWidth } from "../../ui/PaneResizer";
const PluginViewFrame = lazy(() =>
  import("../../ui/PluginViewFrame").then((m) => ({ default: m.PluginViewFrame })),
);

const DataView = lazy(() =>
  import("../DataView").then((m) => ({ default: m.DataView })),
);
const LibraryView = lazy(() =>
  import("../LibraryView").then((m) => ({ default: m.LibraryView })),
);
const UsagePage = lazy(() =>
  import("../UsagePage").then((m) => ({ default: m.UsagePage })),
);
const WorksLibrary = lazy(() =>
  import("../WorksLibrary").then((m) => ({ default: m.WorksLibrary })),
);
const FriendsView = lazy(() =>
  import("../FriendsView").then((m) => ({ default: m.FriendsView })),
);
const SchedulesView = lazy(() =>
  import("../SchedulesView").then((m) => ({ default: m.SchedulesView })),
);

export interface AppSecondaryNav {
  dataOpen: boolean;
  usageOpen: boolean;
  libraryOpen: boolean;
  setLibraryCount: (n: number) => void;
  schedulesOpen: boolean;
  friendsOpen: boolean;
  friendsSubTab: SocialHubTab;
  setFriendsSubTab: (tab: SocialHubTab) => void;
  friendsUnreadCount: number;
  socialItems: SidebarSocialItem[];
  activeSidebarSlot: { key: string; pluginId: string; entry: string; title: string } | null;
  clearPluginNav: () => void;
  activeWorkId: string | null;
  activeWorkVersion: number | null;
  setActiveWork: (id: string | null, version?: number | null) => void;
  activeTopicId: string | null;
  openTopicById: (id: string, topicHint?: Pick<Topic, "externalKey"> | null) => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  openLibraryMemory: () => void;
}

export interface AppSecondaryViewProps {
  nav: AppSecondaryNav;
  workspace: ReturnType<typeof useWorkspaceData>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  actions: ReturnType<typeof useTopicActions>;
  socialChatSlot: React.ReactNode;
  hideSocialRail: boolean;
  socialRail: ReturnType<typeof usePersistedPaneWidth>;
  onSocialChatSelected: () => void;
  onTogglePin: (t: Topic) => Promise<void>;
  onToggleMuteTopic: (t: Topic) => Promise<void>;
  openingFriendDeviceId: string | null;
  onOpenFriendChat: (deviceId: string, sourceTopicId?: string) => Promise<boolean>;
  onScoutInCompanion: (promptText: string) => Promise<void>;
}

function isCatGroupsHubAvailable(extras: ReturnType<typeof useCompanionAndExtras>): boolean {
  return extras.groupsSnapshot
    ? extras.groupsSnapshot.hubAvailable !== false
    : !(extras.friendsSnapshot?.publicRelayDisabled && !extras.friendsSnapshot?.relayUrl);
}

function AppKnowledgeSecondaryView({
  nav,
  workspace,
  modals,
  extras,
  actions,
  jumpToTopic,
}: Pick<AppSecondaryViewProps, "nav" | "workspace" | "modals" | "extras" | "actions"> & {
  jumpToTopic: (topicId: string, msgId?: string) => void;
}) {
  if (nav.dataOpen) {
    return (
      <DataView
        onOpenStorage={() => modals.openSettingsTab("storage")}
        refreshRevision={extras.commonsRevision}
        onTableCountChange={extras.setCommonsTableCount}
        agents={workspace.agents}
        projects={workspace.projects}
        memorySettingsTick={extras.memorySettingsTick}
        onMemorySettingsConsumed={() => extras.setMemorySettingsTick(0)}
        memoryFocusTick={extras.memoryFocusTick}
        onMemoryFocusConsumed={extras.consumeMemoryFocus}
        onOpenMemberSettings={() => modals.openMemberSettings()}
      />
    );
  }
  if (nav.usageOpen) {
    return (
      <UsagePage
        quotaTarget={modals.quotaTarget}
        onQuotaLocated={modals.clearQuotaTarget}
        onOpenAccountSettings={(target) => {
          modals.setSettingsProvider(target);
          modals.setSettingsInitialTab("accounts");
          modals.setSettingsOpen(true);
        }}
        agents={workspace.agents}
        onJumpToTopic={jumpToTopic}
      />
    );
  }
  if (nav.libraryOpen) {
    return (
      <LibraryView
        workspaceProjects={workspace.projects}
        onSummaryChange={nav.setLibraryCount}
        agents={workspace.agents}
        onOpenMemorySettings={() => {
          extras.setMemorySettingsTick((n) => n + 1);
          nav.openLibraryMemory();
        }}
        onOpenMemory={nav.openLibraryMemory}
        onOpenWorks={() => nav.openWorkLibrary()}
        onOpenCLITools={() => modals.openSettingsTab("cli")}
      />
    );
  }
  const directFriendUsesGroup =
    isCatGroupsHubAvailable(extras) && !extras.groupsSnapshot?.preferDirectFriendTopic;
  return (
    <WorksLibrary
      works={workspace.works}
      agents={workspace.agents}
      activeWorkId={nav.activeWorkId}
      activeWorkVersion={nav.activeWorkVersion}
      onSelectWork={(workId, version) => nav.setActiveWork(workId, version ?? null)}
      onJumpToTopic={jumpToTopic}
      onOpenPreviewPlugins={modals.openPreviewPlugins}
      onQuoteWork={actions.handleQuoteWork}
      onWorkUpdated={workspace.upsertWork}
      onWorkDeleted={workspace.removeWork}
      shareContext={{
        friends: extras.friendsSnapshot?.friends ?? [],
        catGroups: extras.groupsSnapshot?.groups ?? [],
        myDeviceId: extras.groupsSnapshot?.myDeviceId ?? extras.friendsSnapshot?.deviceId ?? "",
        catGroupsHubAvailable: directFriendUsesGroup,
        onJumpToTopic: jumpToTopic,
      }}
    />
  );
}

export function AppSecondaryView(props: AppSecondaryViewProps) {
  const {
    nav, workspace, modals, extras, workbench, actions,
    socialChatSlot, hideSocialRail, socialRail, onSocialChatSelected, onTogglePin, onToggleMuteTopic,
    openingFriendDeviceId, onOpenFriendChat, onScoutInCompanion,
  } = props;
  const jumpToTopic = (topicId: string, msgId?: string) => {
    nav.openTopicById(topicId);
    workbench.setSceneExpanded(false);
    workbench.requestFocusMessage(topicId, msgId);
  };

  if (nav.activeSidebarSlot) {
    return (
      <Suspense fallback={null}>
        <PluginViewFrame
          mode="sidebar_nav"
          pluginId={nav.activeSidebarSlot.pluginId}
          entry={nav.activeSidebarSlot.entry}
          title={nav.activeSidebarSlot.title}
          onClose={nav.clearPluginNav}
        />
      </Suspense>
    );
  }
  if (nav.friendsOpen) {
    return (
      <Suspense fallback={null}>
        <FriendsView
          agents={workspace.agents}
          snapshot={extras.friendsSnapshot}
          onSnapshotChange={extras.setFriendsSnapshot}
          activeTab={nav.friendsSubTab}
          onActiveTabChange={nav.setFriendsSubTab}
          socialItems={nav.socialItems}
          chatsUnreadCount={nav.friendsUnreadCount}
          activeChatTopicId={nav.activeTopicId}
          manuallyUnreadTopicId={workspace.manuallyUnreadTopicId}
          hubAvailable={isCatGroupsHubAvailable(extras)}
          hideRail={hideSocialRail}
          railResize={socialRail}
          chatSlot={socialChatSlot}
          onSelectChatTopic={(tid) => {
            onSocialChatSelected();
            nav.openTopicById(tid);
          }}
          onGroupCreated={(tid) => {
            void extras.refreshGroups();
            void workspace.refreshTopics();
            nav.openTopicById(tid, { externalKey: "clowder:group:" });
          }}
          onTogglePinTopic={onTogglePin}
          onToggleMuteTopic={onToggleMuteTopic}
          onMarkTopicUnread={(t) => void workspace.handleMarkTopicUnread(t)}
          onMarkTopicRead={(t) => void workspace.handleMarkTopicRead(t)}
          onArchiveTopic={(t) => void actions.handleArchiveTopic(t)}
          onDeleteTopic={(t) => void actions.handleDeleteTopicPermanently(t.id)}
          openingFriendDeviceId={openingFriendDeviceId}
          onOpenFriendTopic={async (deviceId) => { await onOpenFriendChat(deviceId); }}
          onScoutInCompanion={onScoutInCompanion}
        />
      </Suspense>
    );
  }
  if (nav.schedulesOpen) {
    return (
      <Suspense fallback={null}>
        <SchedulesView
          agents={workspace.agents}
          projects={workspace.projects}
          topics={workspace.topics}
          schedules={workspace.schedules}
          paseoAvailable={workspace.paseoAvailable}
          refreshRevision={workspace.schedulesRevision}
          onRefresh={workspace.refreshSchedules}
          onJumpToTopic={jumpToTopic}
        />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <AppKnowledgeSecondaryView
        nav={nav}
        workspace={workspace}
        modals={modals}
        extras={extras}
        actions={actions}
        jumpToTopic={jumpToTopic}
      />
    </Suspense>
  );
}
