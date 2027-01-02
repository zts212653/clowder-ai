import { useCallback } from "react";
import { openQuotaTrendFlow } from "../../lib/quotaDisplay";
import React, { Suspense, lazy } from "react";

const UpdateNotice = lazy(() =>
  import("../UpdateNotice").then((m) => ({ default: m.UpdateNotice })),
);

const HarnessLoginModal = lazy(() =>
  import("../../ui/HarnessLoginModal").then((m) => ({ default: m.HarnessLoginModal })),
);
const EvolutionDetailModal = lazy(() =>
  import("../EvolutionDetailModal").then((m) => ({ default: m.EvolutionDetailModal })),
);
const InboxDrawer = lazy(() =>
  import("../InboxDrawer").then((m) => ({ default: m.InboxDrawer })),
);
const SearchModal = lazy(() =>
  import("../SearchModal").then((m) => ({ default: m.SearchModal })),
);
const SettingsModal = lazy(() =>
  import("../SettingsModal").then((m) => ({ default: m.SettingsModal })),
);
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useDesktopWindowAndBadges } from "../../hooks/useDesktopWindowAndBadges";
import type { useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { DesktopMultiHostState } from "../../hooks/useDesktopMultiHost";
import { dismissTopicAttentionOnHost, LOCAL_HOST_ID } from "../../lib/desktopHostSync";
import type { InboxHostOption } from "../InboxDrawer";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import { api, type Topic } from "../../lib/api";
import { EVOLUTION_APPLY_ACTION } from "../../lib/approvalCard";
import { SCENE_OVERLAY_BREAKPOINT_PX } from "../../lib/paneWidth";
import { returnToApproval } from "../../lib/workbenchTabs";

export interface AppModalsProps {
  inboxOpen: boolean;
  onCloseInbox: () => void;
  activeTopicId: string | null;
  activeInboxKey: string | null;
  onSetActiveInboxKey: (key: string) => void;
  inboxButtonRef: React.RefObject<HTMLButtonElement | null>;
  customDesktopTitlebar: boolean;
  openTopicById: (id: string) => void;
  usageActive: boolean;
  openUsageView: () => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  onMigrationStarted: (topic: Topic) => void;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  actions: ReturnType<typeof useTopicActions>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
  multiHost: DesktopMultiHostState;
}

function AppSettingsModalSlot({
  openUsageView,
  openWorkLibrary,
  onMigrationStarted,
  workspace,
  prefs,
  modals,
  extras,
  actions,
  windowState,
}: Pick<
  AppModalsProps,
  | "openUsageView"
  | "openWorkLibrary"
  | "onMigrationStarted"
  | "workspace"
  | "prefs"
  | "modals"
  | "extras"
  | "actions"
  | "windowState"
>) {
  return (
    <SettingsModal
      onRegisterProject={actions.handleRegisterProjectPath}
      onOpenTrend={(id) => {
        modals.setSettingsOpen(false);
        modals.setSettingsProvider(undefined);
        openQuotaTrendFlow(id, openUsageView, modals.setQuotaTarget);
      }}
      onOpenWorks={() => {
        modals.setSettingsOpen(false);
        openWorkLibrary();
      }}
      onMigrationStarted={onMigrationStarted}
      agents={workspace.agents}
      projects={workspace.projects}
      companion={extras.companion}
      themePref={prefs.themePref}
      uiStyle={prefs.uiStyle}
      localePref={prefs.localePref}
      resolvedLocale={prefs.resolvedLocale}
      newTopicButtonPosition={prefs.newTopicButtonPosition}
      replyFoldMode={prefs.replyFoldMode}
      onRetryBadge={windowState.badgeFailed ? windowState.retryBadge : undefined}
      notificationPrefs={prefs.notificationPrefs}
      initialTab={modals.settingsInitialTab}
      initialFocusAdapter={modals.settingsFocusAdapter}
      initialProvider={
        modals.settingsInitialTab === "accounts" ? modals.settingsProvider : undefined
      }
      initialPluginId={
        modals.settingsInitialTab === "plugins" ? modals.settingsPluginId : undefined
      }
      initialMemberId={modals.settingsMemberId}
      initialMemberDetailTab={modals.settingsMemberDetailTab}
      initialFocusMemberAdd={modals.settingsFocusMemberAdd}
      initialOpenRoleTemplates={modals.settingsMemberOpenTemplates}
      initialFeedbackDraft={
        modals.settingsInitialTab === "feedback" ? modals.settingsFeedbackPrefill : null
      }
      onConsumeInitialFeedbackDraft={modals.clearFeedbackPrefill}
      harnessesRefreshTick={extras.harnessesRefreshTick}
      onChangeTheme={prefs.setThemePref}
      onChangeUIStyle={prefs.handleChangeUIStyle}
      onChangeLocale={prefs.handleChangeLocale}
      onChangeNewTopicButtonPosition={prefs.handleChangeNewTopicButtonPosition}
      onChangeReplyFoldMode={prefs.handleChangeReplyFoldMode}
      onChangeNotificationPrefs={prefs.setNotificationPrefs}
      onAgentsChanged={workspace.refreshAgents}
      onHarnessesLoaded={extras.setHarnesses}
      onRequestHarnessLogin={(req) => modals.setLoginRequest(req)}
      onOrganizeCompanion={extras.handleOrganizeCompanion}
      onEnableCompanionAutoOrganize={extras.handleEnableCompanionAutoOrganize}
      onOpenCompanionSettings={extras.handleOpenCompanionSettings}
      onFeedbackOpenTopic={actions.handleFeedbackOpenTopic}
      onFeedbackCreateAnalysisTopic={actions.handleFeedbackCreateAnalysisTopic}
      onClose={modals.closeSettings}
    />
  );
}

export function AppModals(props: AppModalsProps) {
  const { openUsageView, modals: { setQuotaTarget } } = props;
  const openUsage = useCallback((id: string) => openQuotaTrendFlow(id, openUsageView, setQuotaTarget), [openUsageView, setQuotaTarget]);
  const {
    inboxOpen,
    onCloseInbox,
    activeTopicId,
    activeInboxKey,
    onSetActiveInboxKey,
    inboxButtonRef,
    customDesktopTitlebar,
    openTopicById,
    openWorkLibrary,
    workspace,
    prefs,
    modals,
    extras,
    workbench,
    multiHost,
  } = props;

  const hostOptions: InboxHostOption[] =
    multiHost.hosts.length > 0 || multiHost.isRemoteHost
      ? [
          { hostId: LOCAL_HOST_ID, hostName: multiHost.localHost.deviceName, isLocal: true },
          ...multiHost.hosts
            .filter((h) => h.online || h.deviceId === multiHost.activeHostId)
            .map((h) => ({ hostId: h.deviceId, hostName: h.deviceName, isLocal: false })),
        ]
      : [];

  return (
    <>
      {inboxOpen && (
        <Suspense fallback={null}>
          <InboxDrawer
            pendingApprovals={workspace.pendingApprovals}
            handledApprovals={workspace.handledApprovals}
            topics={workspace.topics}
            agents={workspace.agents}
            activeTopicId={activeTopicId}
            activeApprovalKey={activeInboxKey}
            activeHostId={multiHost.activeHostId}
            activeHostName={multiHost.activeHostName}
            hostOptions={hostOptions}
            otherHostsInbox={multiHost.otherHostsInbox}
            anchorRef={inboxButtonRef}
            onSelectEntry={(entry) => {
              if (entry.hostId !== undefined && entry.hostId !== multiHost.activeHostId) {
                onCloseInbox();
                multiHost.jumpToHostEntry({
                  key: entry.key,
                  kind: "action",
                  topicId: entry.topicId,
                  topicTitle: "",
                  focusMessageId: entry.focusMessageId,
                  title: "",
                  badgeLabel: "",
                  timestamp: "",
                  hostId: entry.hostId,
                  hostName: entry.hostName || "",
                });
                return;
              }
              onSetActiveInboxKey(entry.key);
              if (entry.approval?.actionType === EVOLUTION_APPLY_ACTION && entry.approval.status !== "pending") {
                modals.setEvolutionDetail(entry.approval);
                onCloseInbox();
                return;
              }
              openTopicById(entry.topicId);
              if (prefs.viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
                workbench.applyTopicWorkbench(entry.topicId, (curr) => returnToApproval(curr, true));
              }
              workbench.setSceneExpanded(false);
              workbench.requestFocusMessage(entry.topicId, entry.focusMessageId);
            }}
            onDismissTopicAttention={async (topicId, hostId) => {
              if (hostId !== undefined && hostId !== multiHost.activeHostId) {
                await dismissTopicAttentionOnHost(hostId, topicId);
                await multiHost.refreshOtherHostsInbox();
                return;
              }
              const updated = await api.dismissNeedsReply(topicId);
              workspace.updateKnownTopic(updated);
            }}
            onClose={onCloseInbox}
          />
        </Suspense>
      )}

      {modals.evolutionDetail && (
        <Suspense fallback={null}>
          <EvolutionDetailModal
            approval={modals.evolutionDetail}
            agents={workspace.agents}
            onClose={() => modals.setEvolutionDetail(null)}
            onUpdated={(updated) => {
              workspace.upsertApproval(updated);
              modals.setEvolutionDetail(updated);
            }}
            onJumpToMessage={(topicId, msgId) => {
              openTopicById(topicId);
              workbench.setSceneExpanded(false);
              workbench.requestFocusMessage(topicId, msgId);
            }}
            onManageTarget={(targetType, targetId) => {
              if (targetType === "profile") {
                modals.openMemberSettings(targetId, "profile");
              } else {
                extras.handleOpenCompanionMemory(targetId);
              }
            }}
          />
        </Suspense>
      )}

      {modals.settingsOpen && (
        <Suspense fallback={null}>
          <AppSettingsModalSlot {...props} />
        </Suspense>
      )}

      {modals.loginRequest && (
        <Suspense fallback={null}>
          <HarnessLoginModal
            request={modals.loginRequest}
            onClose={() => modals.setLoginRequest(null)}
            onLoginSucceeded={() => {
              extras.setHarnessesRefreshTick((n) => n + 1);
              void workspace.refreshAgents();
            }}
            onRetryAgent={async (topicId, agentId) => {
              await api.retryTopicAgent(topicId, agentId);
            }}
          />
        </Suspense>
      )}

      {modals.searchOpen && (
        <Suspense fallback={null}>
          <SearchModal
            initialQuery={modals.searchInitialQuery}
            projects={workspace.projects}
            agents={workspace.agents}
            topics={workspace.topics}
            archivedTopicsCount={workspace.archivedTopicsCount}
            onJump={(topicId, msgId, seq) => {
              openTopicById(topicId);
              workbench.setSceneExpanded(false);
              modals.setSearchTarget(msgId ?? null);
              workbench.requestFocusMessage(topicId, msgId, seq);
            }}
            onOpenWork={(workId, version) => openWorkLibrary(workId, version)}
            onClose={() => modals.setSearchOpen(false)}
          />
        </Suspense>
      )}

      <Suspense fallback={null}>
        <UpdateNotice
          usageActive={props.usageActive}
          openUsage={openUsage}
          notify={!props.windowState.windowFocused && !prefs.notificationPrefs.muted && prefs.notificationPrefs.desktopEnabled}
          hideAppCornerPill={customDesktopTitlebar}
          onOpenCLISettings={() => {
            modals.setSettingsFocusMemberAdd(false);
            modals.setSettingsInitialTab("cli");
            modals.setSettingsOpen(true);
          }}
        />
      </Suspense>
    </>
  );
}
