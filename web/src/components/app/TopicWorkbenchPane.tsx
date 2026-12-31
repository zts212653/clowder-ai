import { SceneRunning } from "../scene/SceneRunning";
import { Suspense, lazy, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InboxFeedback } from "../ApprovalWorks";
import { FeedbackDraftOpenerContext } from "../FeedbackDraftApproval";
import { EvolutionDetailOpenerContext } from "../EvolutionApprovalParts";
import { ChatPane } from "../chat/ChatPane";
import { FileActionProvider } from "../../ui/FileContextMenu";
import { PaneResizer } from "../../ui/PaneResizer";
import { SaveWorkProvider } from "../../ui/SaveWork";
import { ScenePanel } from "../scene/ScenePanel";
import { isPathUnderRoot } from "../scene/sceneUtils";
import type { BrowsingWorktree } from "../../ui/WorktreePopover";
import { OpenVisualContext } from "../markdown/HtmlVisualFrame";
import { WorkbenchTabContent } from "./WorkbenchTabContent";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicStream } from "../../hooks/useTopicStream";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { useTopicWorktrees } from "../../hooks/useTopicWorktrees";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import {
  api,
  groupIdFromTopic,
  isCompanionDailyTopic,
  isFriendTopic,
  isGroupTopic,
  type Approval,
  type Attachment,
  type CatGroupView,
  type DeliveryMode,
  type MessageQuote,
  type Topic,
  type Work,
} from "../../lib/api";
import { supportsEmbeddedBrowser } from "../../lib/desktopBridge";
import { extractFriendDeviceIdFromTopic } from "../../lib/friendPrivacy";
import { maxPositiveSeq } from "../../lib/historyWindow";
import {
  buildOptimisticScopeKey,
  mergeOptimisticMessages,
  sendOptimisticMessage,
  useOptimisticMessages,
} from "../../lib/optimisticMessages";
import { relayClient } from "../../lib/relayClient";
import {
  buildVirtualDirectFriendGroup,
  isDirectFriendGroup,
  isVirtualFriendDirectGroup,
} from "../../lib/sidebarCatGroups";
import { buildLoopMarkdownLink } from "../../lib/loopLink";
import { writeLastNewTopicLeadAgentId } from "../../lib/newTopicPrefs";
import { toast } from "../../lib/toast";
import { SCENE_OVERLAY_BREAKPOINT_PX, SCENE_WIDTH_SPEC } from "../../lib/paneWidth";
import { pickRsiBoard } from "../../lib/works";

const CompanionPanel = lazy(() =>
  import("../CompanionPanel").then((m) => ({ default: m.CompanionPanel })),
);
const GroupCreateModal = lazy(() =>
  import("../groups/GroupCreateModal").then((m) => ({ default: m.GroupCreateModal })),
);
const GroupInspectorPanel = lazy(() =>
  import("../groups/GroupInspectorPanel").then((m) => ({ default: m.GroupInspectorPanel })),
);
import {
  makeFileCenterTab,
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
} from "../../lib/workbenchTabs";

export interface TopicWorkbenchPaneProps {
  onNewTopicFromLoop: (loop: import("../../lib/api").CompanionOpenLoop) => void;
  activeTopic: Topic;
  activeTopicWorks: Work[];
  approvalsById: Map<string, Approval>;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  stream: ReturnType<typeof useTopicStream>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  actions: ReturnType<typeof useTopicActions>;
  openTopicById: (id: string) => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  onOpenTopic: (topicId: string) => void;
  onTogglePin: (topic: Topic) => Promise<void>;
  onToggleMute: (topic: Topic) => Promise<void>;
  onChatCanvasMounted?: (topicId: string | null, expectedPrevId?: string) => void;
}

type TopicChatSlotProps = Omit<
  TopicWorkbenchPaneProps,
  "openWorkLibrary" | "onOpenTopic"
>;

function buildTopicChatHandlers(
  props: TopicChatSlotProps,
  resolvedMessagesRef: React.RefObject<readonly import("../../lib/api").Message[]>,
  activeTopicIdRef: React.RefObject<string>,
) {
  const { activeTopic, workspace, prefs, modals, extras, workbench, stream, worktrees } = props;
  return {
    onToggleScene: () => {
      if (workbench.showCompanion) {
        extras.setCompanionPanelOpen((v) => !v);
        return;
      }
      workbench.setSceneExpanded(false);
      workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, !curr.sceneOpen));
    },
    onOpenFilesPanel: (openAttachPicker = false) => {
      workbench.setSceneExpanded(false);
      workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(selectTab(curr), true));
      if (openAttachPicker) workbench.setRefPickerOpen(true);
    },
    onRenameTopic: async (title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      workspace.updateKnownTopic(await api.updateTopic(activeTopic.id, { title: trimmed }));
      await workspace.refreshTopics();
    },
    onTogglePin: () => props.onTogglePin(activeTopic),
    onSetLeadAgent: async (leadAgentId: string) => {
      writeLastNewTopicLeadAgentId(leadAgentId);
      workspace.updateKnownTopic(await api.updateTopic(activeTopic.id, { leadAgentId }));
    },
    onToggleEndless: async (endlessMode: boolean) => {
      workspace.updateKnownTopic(await api.updateTopic(activeTopic.id, { endlessMode }));
    },
    onSaveEndlessGoal: async (endlessGoal: string) => {
      workspace.updateKnownTopic(await api.updateTopic(activeTopic.id, { endlessGoal }));
    },
    onSetAgentEfforts: async (agentEfforts: Record<string, string>) => {
      workspace.updateKnownTopic(await api.updateTopic(activeTopic.id, { agentEfforts }));
    },
    onSend: async (
      content: string,
      attachmentIds?: string[],
      delivery?: DeliveryMode,
      quote?: MessageQuote,
      attachments?: Attachment[],
    ) => {
      const targetTopicId = activeTopic.id;
      const attIds = attachmentIds ?? [];
      if (delivery === "queue") {
        const res = await api.postMessage(targetTopicId, content, { attachmentIds: attIds, quote, delivery });
        stream.applySentResult(targetTopicId, res);
        return;
      }
      const targetHostId = relayClient.getActiveHostId();
      const scopeKey = buildOptimisticScopeKey(targetHostId, targetTopicId);
      const getTargetConfirmed = () =>
        activeTopicIdRef.current === targetTopicId && relayClient.getActiveHostId() === targetHostId
          ? resolvedMessagesRef.current
          : [];
      const afterMaxSeq = maxPositiveSeq(getTargetConfirmed());
      sendOptimisticMessage({
        scopeKey,
        topicId: targetTopicId,
        afterMaxSeq,
        getCurrentMaxSeq: () => maxPositiveSeq(getTargetConfirmed()),
        getConfirmedMessages: getTargetConfirmed,
        verifyUnsent: async () =>
          (await api.listMessages(targetTopicId, { compact: true, afterSeq: afterMaxSeq, limit: 20 })).messages ?? [],
        senderName: prefs.userProfile.name,
        content,
        attachments,
        attachmentIds: attIds,
        delivery,
        quote,
        post: () => api.postMessage(targetTopicId, content, { attachmentIds: attIds, quote, delivery }),
        onSettled: (res) => stream.applySentResult(targetTopicId, res),
        onSavedError: (err) => toast.error(err.message),
        onFailure: (msg) => toast.error(msg),
      });
    },
    onCancel: async (keepQueue = false, agentId?: string) => {
      const targetAgentId = (agentId ?? "").trim();
      const remaining = targetAgentId ? stream.resolvedActiveAgents.filter((id) => id !== targetAgentId) : [];
      if (!targetAgentId || remaining.length === 0) {
        workspace.suppressedStopUntilRef.current.set(activeTopic.id, Date.now() + 8000);
      }
      const res = await api.cancelTopic(activeTopic.id, { keepQueue, agentId: targetAgentId || undefined });
      if (res.queue) stream.setTopicQueue(res.queue);
    },
    onBrowseWorktree: (wt: BrowsingWorktree) => {
      const isMain = worktrees.worktreeRepos.some((r) => r.worktrees.some((w) => w.isMain && w.path === wt.path));
      worktrees.setBrowseWorktree(isMain ? null : wt);
      workbench.setSceneExpanded(false);
      workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(selectTab(curr), true));
    },
    onSwitchCompanionMainCat: async (agentId: string) => {
      extras.setCompanion(await api.updateCompanionConfig({ mainAgentId: agentId }));
      await workspace.refreshTopics();
    },
    onOpenMemberSettings: (tab: Parameters<typeof modals.setSettingsInitialTab>[0] = "members") => {
      modals.setSettingsInitialTab(tab);
      modals.setSettingsOpen(true);
    },
    onFocusMessageHandled: (seq?: number) => {
      modals.setSearchTarget(null);
      workbench.clearFocusMessage(seq);
    },
  };
}

function TopicChatSlot(
  props: TopicChatSlotProps & {
    activeGroup: CatGroupView | null;
    onOpenGroupInvite: () => void;
    onOpenGroupSafetySettings: () => void;
    onTightenGroupWakePolicy: (groupId: string) => Promise<void>;
    onTightenFriendPolicy: (deviceId: string) => Promise<void>;
  },
) {
  const {
    activeTopic, activeTopicWorks, approvalsById, workspace, prefs, modals, extras, workbench, stream, worktrees,
    actions, openTopicById, activeGroup, onOpenGroupInvite,
    onOpenGroupSafetySettings, onTightenGroupWakePolicy, onTightenFriendPolicy,
  } = props;
  const rsiBoardWork = activeTopic.endlessMode ? pickRsiBoard(activeTopicWorks) : null;
  const rsiBoard = rsiBoardWork
    ? { version: rsiBoardWork.latestVersion, title: rsiBoardWork.title, open: () => workbench.openWorkView(rsiBoardWork.id) }
    : null;
  const resolvedMessagesRef = useRef(stream.resolvedTopicMessages);
  resolvedMessagesRef.current = stream.resolvedTopicMessages;
  const activeTopicIdRef = useRef(activeTopic.id);
  activeTopicIdRef.current = activeTopic.id;
  const optimisticScopeKey = buildOptimisticScopeKey(relayClient.getActiveHostId(), activeTopic.id);
  const pendingOutgoing = useOptimisticMessages(optimisticScopeKey);
  const displayedMessages = useMemo(
    () => mergeOptimisticMessages(stream.resolvedTopicMessages, pendingOutgoing),
    [stream.resolvedTopicMessages, pendingOutgoing],
  );
  const h = buildTopicChatHandlers(props, resolvedMessagesRef, activeTopicIdRef);
  const isCompanionActiveTopic = isCompanionDailyTopic(
    activeTopic,
    extras.companion?.config.topicId,
  );
  const activeGroupMyId = extras.groupsSnapshot?.myDeviceId ?? extras.friendsSnapshot?.deviceId ?? "";
  const virtualDirectGroup =
    !activeGroup && isFriendTopic(activeTopic)
      ? buildVirtualDirectFriendGroup({
          topic: activeTopic,
          friend: extras.friendsSnapshot?.friends.find(
            (f) => f.deviceId === extractFriendDeviceIdFromTopic(activeTopic),
          ),
          myDeviceId: activeGroupMyId,
          myName: extras.friendsSnapshot?.profile.displayName,
          myAvatar: extras.friendsSnapshot?.profile.avatar,
          localAgents: workspace.agents,
          globalExposedCatIds: extras.friendsSnapshot?.profile.exposedCatIds,
        })
      : null;
  const effectiveGroup = activeGroup ?? virtualDirectGroup;
  const isActiveDirectGroup = Boolean(effectiveGroup && isDirectFriendGroup(effectiveGroup, activeGroupMyId));
  const handleRename = effectiveGroup
    ? isActiveDirectGroup
      ? async () => {}
      : async (nextTitle: string) => {
          const clean = nextTitle.trim();
          if (!clean || clean === effectiveGroup.name) return;
          const updated = await api.updateGroup(effectiveGroup.id, { name: clean });
          extras.setGroupsSnapshot((prev) =>
            prev
              ? { ...prev, groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)) }
              : prev,
          );
          void workspace.refreshTopics();
        }
    : h.onRenameTopic;

  return (
    <FeedbackDraftOpenerContext.Provider
      value={{
        openPrefill: modals.openFeedbackWithPrefill,
        openFeedbackTab: () => modals.openSettingsTab("feedback"),
      }}
    >
    <EvolutionDetailOpenerContext.Provider value={modals.setEvolutionDetail}>
    <ChatPane
      readingWidth={prefs.readingWidth}
      onReadingWidth={prefs.setReadingWidth}
      replyFoldMode={prefs.replyFoldMode}
      focusComposerTick={workbench.focusComposerTick}
      topic={activeTopic}
      projects={workspace.projects}
      messages={displayedMessages}
      messagesLoaded={stream.resolvedTopicMessagesLoaded}
      messagesLoadError={stream.resolvedTopicMessagesLoadError}
      onRetryLoadMessages={stream.retryLoadMessages}
      messagesAuthoritative={stream.resolvedTopicMessagesAuthoritative}
      messagesSyncEpoch={stream.resolvedTopicMessagesSyncEpoch}
      hasMoreMessages={stream.resolvedHasMoreMessages}
      loadingOlderMessages={stream.resolvedLoadingOlderMessages}
      onLoadOlderMessages={stream.loadOlderMessages}
      onBackfillToAnchor={stream.backfillToAnchor}
      agents={workspace.agents}
      harnesses={extras.harnesses}
      activeAgents={stream.resolvedActiveAgents}
      activeAgentStates={stream.resolvedActiveAgentStates}
      queue={stream.topicQueue}
      onQueueChange={stream.setTopicQueue}
      sceneOpen={workbench.showCompanion ? extras.companionPanelOpen : workbench.sceneOpen}
      openWorkbenchTabCount={workbench.showCompanion ? 0 : workbench.workbenchTabs.length}
      onOpenFileTab={(fileRef) =>
        workbench.openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
      }
      onToggleScene={h.onToggleScene}
      onOpenFilesPanel={h.onOpenFilesPanel}
      onAttachRefProject={actions.handleAttachRefProject}
      onAttachRefPath={actions.handleAttachRefPath}
      onRemoveProject={actions.handleRemoveProject}
      onDeleteProject={actions.handleDeleteProject}
      onSetPrimaryProject={actions.handleSetPrimaryProject}
      onRenameTopic={handleRename}
      onTogglePin={h.onTogglePin}
      onSetLeadAgent={h.onSetLeadAgent}
      onToggleEndless={h.onToggleEndless}
      onSaveEndlessGoal={h.onSaveEndlessGoal}
      rsiBoard={rsiBoard}
      onSetAgentEfforts={h.onSetAgentEfforts}
      onSend={h.onSend}
      approvalsById={approvalsById}
      pendingApprovals={workspace.pendingApprovals}
      onResolveApproval={async (approvalId, body) => {
        const settled = await api.resolveApproval(approvalId, body);
        workspace.upsertApproval(settled);
        return settled;
      }}
      onCancel={h.onCancel}
      onDismissStatus={async () => {
        workspace.updateKnownTopic(await api.dismissNeedsReply(activeTopic.id));
      }}
      onOpenMemberSettings={h.onOpenMemberSettings}
      onUnarchiveTopic={async () => actions.handleUnarchiveTopic(activeTopic.id)}
      onDeleteTopicPermanently={async () => actions.handleDeleteTopicPermanently(activeTopic.id)}
      focusMessageId={workbench.focusMessageId}
      focusTargetSeq={workbench.focusTargetSeq}
      onLoadMessagesToSeq={stream.loadMessagesToSeq}
      onSearchHit={(id, seq) => workbench.requestFocusMessage(activeTopic.id, id, seq)}
      focusMessageSeq={workbench.focusMessageSeq}
      searchTarget={modals.searchTarget}
      onFocusMessageHandled={h.onFocusMessageHandled}
      onSelectTopic={openTopicById}
      works={workspace.works}
      onOpenWork={workbench.openWorkView}
      worktreeRepos={worktrees.worktreeRepos}
      worktreesLoading={worktrees.worktreesLoading}
      onRefreshWorktrees={() => worktrees.loadWorktrees(activeTopic.id, false)}
      onBrowseWorktree={h.onBrowseWorktree}
      onRemoveWorktrees={worktrees.handleRemoveWorktrees}
      onRequestHarnessLogin={(req) => modals.setLoginRequest(req)}
      allTopics={workspace.topics}
      onSpawnSubtopic={
        isCompanionActiveTopic
          ? undefined
          : async (opts) => actions.handleSpawnSubtopic(activeTopic, opts)
      }
      onDetachTopic={async () => actions.handleDetachTopic(activeTopic)}
      companionSnapshot={isCompanionActiveTopic ? extras.companion : null}
      friendsSnapshot={extras.friendsSnapshot}
      onTightenFriendPolicy={onTightenFriendPolicy}
      groupCtx={
        effectiveGroup
          ? {
              group: effectiveGroup,
              myDeviceId: activeGroupMyId,
              friends: extras.friendsSnapshot?.friends,
              onOpenInvite: onOpenGroupInvite,
              onOpenSafetySettings: isVirtualFriendDirectGroup(effectiveGroup)
                ? () => {
                    const peerId = extractFriendDeviceIdFromTopic(activeTopic);
                    if (peerId) void onTightenFriendPolicy(peerId);
                  }
                : onOpenGroupSafetySettings,
              onTightenWakePolicy: isVirtualFriendDirectGroup(effectiveGroup)
                ? async () => {
                    const peerId = extractFriendDeviceIdFromTopic(activeTopic);
                    if (peerId) await onTightenFriendPolicy(peerId);
                  }
                : onTightenGroupWakePolicy,
            }
          : null
      }
      onSwitchCompanionMainCat={h.onSwitchCompanionMainCat}
    />
    </EvolutionDetailOpenerContext.Provider>
    </FeedbackDraftOpenerContext.Provider>
  );
}

function TopicSceneResizer({
  activeTopicId,
  prefs,
  workbench,
}: {
  activeTopicId: string;
  prefs: TopicWorkbenchPaneProps["prefs"];
  workbench: TopicWorkbenchPaneProps["workbench"];
}) {
  const { L } = prefs.i18nCtxValue;
  const defaultWidth = workbench.isViewingWorkbenchTab
    ? prefs.comfortableReaderWidth
    : SCENE_WIDTH_SPEC.defaultWidth;
  const applyWidth = (px: number, persist: boolean) => {
    const ratio = sceneWidthRatioFromWidth(px, prefs.viewportWidth);
    workbench.applyTopicWorkbench(
      activeTopicId,
      (curr) => (workbench.isViewingWorkbenchTab ? setSceneWidthRatio(curr, ratio) : setBrowseWidthRatio(curr, ratio)),
      persist,
    );
  };
  return (
    <PaneResizer
      side="right"
      variant="edge"
      width={workbench.effectiveSceneWidth}
      defaultWidth={defaultWidth}
      minWidth={SCENE_WIDTH_SPEC.minWidth}
      maxWidth={prefs.sceneMaxWidth}
      label={L("调整右侧工作台宽度", "Resize workbench panel")}
      onChange={(next) => applyWidth(next, false)}
      onCommit={(finalWidth) => applyWidth(finalWidth, true)}
      onReset={() => applyWidth(defaultWidth, true)}
    />
  );
}

function TopicSceneSlot({
  activeTopic,
  activeTopicWorks,
  workspace,
  prefs,
  modals,
  extras,
  workbench,
  stream,
  worktrees,
  actions,
  openTopicById,
  openWorkLibrary,
}: Omit<TopicWorkbenchPaneProps, "approvalsById" | "onOpenTopic">) {
  return (
    <ScenePanel
      runningPanel={<SceneRunning topics={workspace.topics} agents={workspace.agents}
        current={activeTopic.id} open={openTopicById} />}
      onNewTerminal={() => workbench.openTerminalTab(worktrees.browseWorktree?.path)}
      onNewBrowser={supportsEmbeddedBrowser() ? () => workbench.openBrowserTab("") : undefined}
      workbenchTabs={workbench.workbenchTabs}
      activeWorkbenchTabId={workbench.activeWorkbenchTab?.id}
      onSelectWorkbenchTab={(id) => {
        if (!id) workbench.setSceneExpanded(false);
        workbench.selectWorkbenchTab(activeTopic.id, id);
      }}
      onPinWorkbenchTab={(id) => workbench.toggleWorkbenchTabPin(activeTopic.id, id)}
      onCloseWorkbenchTab={(id, scope) => workbench.closeWorkbenchTab(activeTopic.id, id, scope)}
      expanded={workbench.sceneExpanded}
      onToggleExpanded={() => workbench.setSceneExpanded((v) => !v)}
      activeTabContent={
        <WorkbenchTabContent
          activeTopic={activeTopic}
          activeWorkbenchTab={workbench.activeWorkbenchTab}
          agents={workspace.agents}
          works={workspace.works}
          worktreeRepos={worktrees.worktreeRepos}
          approvalPin={workbench.approvalPin}
          sourceApproval={workbench.sourceApproval}
          workbenchByTopicRef={workbench.workbenchByTopicRef}
          applyTopicWorkbench={workbench.applyTopicWorkbench}
          openWorkbenchTab={workbench.openWorkbenchTab}
          openWorkView={workbench.openWorkView}
          openWorkLibrary={openWorkLibrary}
          openPreviewPlugins={modals.openPreviewPlugins}
          focusApproval={workbench.focusApproval}
          quoteInlineInChat={workbench.quoteInlineInChat}
          quoteInlineInChatRef={workbench.quoteInlineInChatRef}
          quoteInChat={workbench.quoteInChat}
          quoteBlockInChat={workbench.quoteBlockInChat}
          shareContext={{
            friends: extras.friendsSnapshot?.friends ?? [],
            catGroups: extras.groupsSnapshot?.groups ?? [],
            myDeviceId: extras.groupsSnapshot?.myDeviceId ?? extras.friendsSnapshot?.deviceId ?? "",
            catGroupsHubAvailable:
              (extras.groupsSnapshot
                ? extras.groupsSnapshot.hubAvailable !== false
                : !(extras.friendsSnapshot?.publicRelayDisabled && !extras.friendsSnapshot?.relayUrl)) &&
              !extras.groupsSnapshot?.preferDirectFriendTopic,
            onJumpToTopic: (topicId) => {
              openTopicById(topicId);
              workbench.setSceneExpanded(false);
            },
          }}
        />
      }
      width={workbench.effectiveSceneWidth}
      resizer={<TopicSceneResizer activeTopicId={activeTopic.id} prefs={prefs} workbench={workbench} />}
      topic={activeTopic}
      projects={workspace.projects}
      agents={workspace.agents}
      worktreeRepos={worktrees.worktreeReposSnapshot}
      topicWorks={activeTopicWorks}
      watchClientId={stream.watchClientId}
      fsReconnectTick={stream.fsReconnectTick}
      subscribeFSTree={stream.subscribeFSTree}
      refPickerOpen={workbench.refPickerOpen}
      onRefPickerOpenChange={workbench.setRefPickerOpen}
      onAttachRefProject={actions.handleAttachRefProject}
      onAttachRefPath={actions.handleAttachRefPath}
      onRemoveProject={actions.handleRemoveProject}
      onDeleteProject={actions.handleDeleteProject}
      onSetPrimaryProject={actions.handleSetPrimaryProject}
      onClose={() => {
        workbench.setSceneExpanded(false);
        if (extras.companion?.config.topicId === activeTopic.id) extras.setCompanionPanelOpen(false);
        workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
        workbench.setRefPickerOpen(false);
      }}
      revealTarget={workbench.revealTreeTarget}
      browseWorktree={worktrees.browseWorktree}
      onBrowseWorktree={(wt) => {
        const isMain = worktrees.worktreeRepos.some((r) => r.worktrees.some((w) => w.isMain && w.path === wt.path));
        worktrees.setBrowseWorktree(isMain ? null : wt);
        workbench.setSceneExpanded(false);
        workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(selectTab(curr), true));
      }}
      onResetBrowseWorktree={() => worktrees.setBrowseWorktree(null)}
      onSelectTopic={openTopicById}
      onOpenFile={(fileRef) =>
        workbench.openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
      }
      onOpenDiff={(tab) => workbench.openWorkbenchTab(activeTopic.id, tab)}
      onQuoteFile={workbench.quoteInlineInChat}
      onOpenWork={workbench.openWorkView}
    />
  );
}

export function TopicWorkbenchPane(props: TopicWorkbenchPaneProps) {
  const { activeTopic, workspace, prefs, modals, extras, workbench, openWorkLibrary, onOpenTopic, onChatCanvasMounted } = props;
  const { L } = prefs.i18nCtxValue;
  const [groupInviteOpen, setGroupInviteOpen] = useState(false);
  const [groupFocusSafetyTick, setGroupFocusSafetyTick] = useState(0);

  useLayoutEffect(() => {
    onChatCanvasMounted?.(activeTopic.id);
    return () => {
      onChatCanvasMounted?.(null, activeTopic.id);
    };
  }, [activeTopic.id, onChatCanvasMounted]);

  const activeGroupId = isGroupTopic(activeTopic) ? groupIdFromTopic(activeTopic) : "";
  const activeGroup = activeGroupId
    ? (extras.groupsSnapshot?.groups.find((g) => g.id === activeGroupId) ?? null)
    : null;

  const handleOpenGroupSafetySettings = () => {
    workbench.setSceneExpanded(false);
    if (workbench.activeWorkbenchTab) {
      workbench.selectWorkbenchTab(activeTopic.id, undefined);
    }
    workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, true));
    setGroupFocusSafetyTick((n) => n + 1);
  };

  const handleTightenGroupWakePolicy = async (groupId: string) => {
    const updated = await api.updateGroup(groupId, { wakePolicy: "confirm" });
    extras.setGroupsSnapshot((prev) =>
      prev
        ? { ...prev, groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)) }
        : prev,
    );
    toast.success(L("已切回「每次先提示再运行」", "Switched to \"Ask before running\""));
  };

  const handleTightenFriendPolicy = async (deviceId: string) => {
    const nextSnap = await api.updateFriend(deviceId, { replyPolicy: "ask_before_send" });
    extras.setFriendsSnapshot(nextSnap);
    toast.success(L("已切回「发送前问我」", "Switched to \"Ask before sending\""));
  };

  return (
    <SaveWorkProvider topicId={activeTopic.id} open={openWorkLibrary}>
      <FileActionProvider
        topicId={activeTopic.id}
        projects={activeTopic.projects}
        hostOS={prefs.hostOS}
        onOpenFileTab={(fileRef) =>
          workbench.openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
        }
        onQuoteFile={workbench.quoteInlineInChat}
        onRevealInFileTree={(absPath) => {
          let matchedDerived: BrowsingWorktree | null = null;
          for (const repo of props.worktrees.worktreeRepos) {
            for (const wt of repo.worktrees) {
              if (!wt.isMain && !wt.prunable && isPathUnderRoot(absPath, wt.path)) {
                matchedDerived = {
                  projectId: repo.projectId,
                  path: wt.path,
                  branch: wt.branch,
                  dirName: wt.dirName,
                };
                break;
              }
            }
            if (matchedDerived) break;
          }
          if (matchedDerived) {
            props.worktrees.setBrowseWorktree(matchedDerived);
          } else if (
            props.worktrees.browseWorktree &&
            activeTopic.projects.some((p) => isPathUnderRoot(absPath, p.path))
          ) {
            props.worktrees.setBrowseWorktree(null);
          }
          workbench.setSceneExpanded(false);
          workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(selectTab(curr), true));
          workbench.setRevealTreeTarget((prev) => ({ path: absPath, seq: (prev?.seq ?? 0) + 1 }));
        }}
      >
        <OpenVisualContext.Provider value={workbench.openVisualTab}>
          <InboxFeedback.Provider value={workbench.feedback}>
            <TopicChatSlot
              {...props}
              activeGroup={activeGroup}
              onOpenGroupInvite={() => setGroupInviteOpen(true)}
              onOpenGroupSafetySettings={handleOpenGroupSafetySettings}
              onTightenGroupWakePolicy={handleTightenGroupWakePolicy}
              onTightenFriendPolicy={handleTightenFriendPolicy}
            />
          </InboxFeedback.Provider>
        </OpenVisualContext.Provider>
        {workbench.showCompanion && extras.companion ? (
          extras.companionPanelOpen && (
            <Suspense fallback={null}>
              <CompanionPanel
                snapshot={extras.companion}
                agents={workspace.agents}
                width={workbench.effectiveSceneWidth}
                resizer={
                  <PaneResizer
                    side="right"
                    variant="edge"
                    width={workbench.effectiveSceneWidth}
                    defaultWidth={SCENE_WIDTH_SPEC.defaultWidth}
                    minWidth={SCENE_WIDTH_SPEC.minWidth}
                    maxWidth={prefs.sceneMaxWidth}
                    label={L("调整右侧记忆与挂念面板宽度", "Resize memory & follow-ups panel")}
                    onChange={(next) => {
                      const ratio = sceneWidthRatioFromWidth(next, prefs.viewportWidth);
                      workbench.applyTopicWorkbench(activeTopic.id, (curr) => setBrowseWidthRatio(curr, ratio), false);
                    }}
                    onCommit={(finalWidth) => {
                      const ratio = sceneWidthRatioFromWidth(finalWidth, prefs.viewportWidth);
                      workbench.applyTopicWorkbench(activeTopic.id, (curr) => setBrowseWidthRatio(curr, ratio));
                    }}
                    onReset={() => {
                      const ratio = sceneWidthRatioFromWidth(SCENE_WIDTH_SPEC.defaultWidth, prefs.viewportWidth);
                      workbench.applyTopicWorkbench(activeTopic.id, (curr) => setBrowseWidthRatio(curr, ratio));
                    }}
                  />
                }
                focusMemoryId={extras.focusCompanionMemoryId}
                onFocusMemoryHandled={() => extras.setFocusCompanionMemoryId(null)}
                focusLoopId={extras.focusCompanionLoopId}
                onFocusLoopHandled={() => extras.setFocusCompanionLoopId(null)}
                focusRhythm={extras.focusCompanionRhythm}
                onFocusRhythmHandled={() => extras.setFocusCompanionRhythm(false)}
                onOpenMemberSettings={modals.openMemberSettings}
                onOrganizeNow={extras.handleOrganizeCompanion}
                onSnapshotChange={(next) => extras.setCompanion(next)}
                onNewTopicFromLoop={props.onNewTopicFromLoop}
                onQuoteLoop={(lp) => {
                  workbench.quoteInlineInChat(buildLoopMarkdownLink(lp.id, lp.title));
                  if (prefs.viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) extras.setCompanionPanelOpen(false);
                }}
                onOpenTopic={onOpenTopic}
              />
            </Suspense>
          )
        ) : activeGroup && !workbench.activeWorkbenchTab ? (
          workbench.sceneOpen && (
            <Suspense fallback={null}>
              <GroupInspectorPanel
                group={activeGroup}
                myDeviceId={extras.groupsSnapshot?.myDeviceId ?? ""}
                agents={workspace.agents}
                friends={extras.friendsSnapshot?.friends ?? []}
                muted={Boolean(activeTopic.muted)}
                focusSafetyTick={groupFocusSafetyTick}
                onClose={() => {
                  workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
                }}
                onToggleMute={() => props.onToggleMute(activeTopic)}
                onSnapshotChange={extras.setGroupsSnapshot}
                onGroupUpdated={(nextGroup) => {
                  extras.setGroupsSnapshot((prev) =>
                    prev
                      ? {
                          ...prev,
                          groups: prev.groups.map((g) => (g.id === nextGroup.id ? nextGroup : g)),
                        }
                      : prev,
                  );
                }}
                onMentionCat={(mentionText) => {
                  workbench.quoteInlineInChat(mentionText);
                }}
                onLeftGroup={() => {
                  void workspace.refreshTopics();
                }}
              />
            </Suspense>
          )
        ) : (
          workbench.sceneOpen && <TopicSceneSlot {...props} />
        )}
        {groupInviteOpen && activeGroup && !isDirectFriendGroup(activeGroup, extras.groupsSnapshot?.myDeviceId ?? extras.friendsSnapshot?.deviceId ?? "") && (
          <Suspense fallback={null}>
            <GroupCreateModal
              mode="invite"
              group={activeGroup}
              friends={extras.friendsSnapshot?.friends ?? []}
              agents={workspace.agents}
              onClose={() => setGroupInviteOpen(false)}
              onInvited={extras.setGroupsSnapshot}
            />
          </Suspense>
        )}
      </FileActionProvider>
    </SaveWorkProvider>
  );
}
