import { Suspense, lazy, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InboxFeedback } from "../ApprovalWorks";
import { FeedbackDraftOpenerContext } from "../FeedbackDraftApproval";
import { EvolutionDetailOpenerContext } from "../EvolutionApprovalParts";
import { ChatPane } from "../chat/ChatPane";
import { FileActionProvider } from "../../ui/FileContextMenu";
import { SaveWorkProvider } from "../../ui/SaveWork";
import { TopicLinkProvider, useTopicLinkContext } from "../../ui/TopicLinkContext";
import { isPathUnderRoot } from "../scene/sceneUtils";
import type { BrowsingWorktree } from "../../ui/WorktreePopover";
import { OpenVisualContext } from "../markdown/HtmlVisualFrame";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import { postTopicMessageWithOptimistic } from "../../hooks/topicStreamEcho";
import { useSocialThreadPane, type PreferredSocialThreadHint } from "../../hooks/useSocialThreadPane";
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
import { extractFriendDeviceIdFromTopic } from "../../lib/friendPrivacy";
import {
  buildOptimisticScopeKey,
  mergeOptimisticMessages,
  useOptimisticMessages,
} from "../../lib/optimisticMessages";
import { relayClient } from "../../lib/relayClient";
import {
  buildVirtualDirectFriendGroup,
  isDirectFriendGroup,
  isVirtualFriendDirectGroup,
} from "../../lib/sidebarCatGroups";
import { writeLastNewTopicLeadAgentId } from "../../lib/newTopicPrefs";
import { toast } from "../../lib/toast";
import { pickRsiBoard } from "../../lib/works";
import {
  makeFileCenterTab,
  selectTab,
  setSceneOpen as setWorkbenchSceneOpen,
} from "../../lib/workbenchTabs";
import { getScenePane } from "./scenePane";
import { TopicRightPaneSlot } from "./TopicRightPaneSlot";

const GroupCreateModal = lazy(() =>
  import("../groups/GroupCreateModal").then((m) => ({ default: m.GroupCreateModal })),
);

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
  onLocateTopic?: (topic: Topic) => void;
  onTogglePin: (topic: Topic) => Promise<void>;
  onToggleMute: (topic: Topic) => Promise<void>;
  openingFriendDeviceId?: string | null;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
  preferredSocialThreadHint?: PreferredSocialThreadHint | null;
  onChatCanvasMounted?: (topicId: string | null, expectedPrevId?: string) => void;
  windowFocused?: boolean;
  socialRailVisible?: boolean;
  socialRailWidth?: number;
  showSocialRailToggle?: boolean;
  onToggleSocialRail?: () => void;
  onSocialThreadOpenChange?: (open: boolean) => void;
}

type TopicChatSlotProps = Omit<
  TopicWorkbenchPaneProps,
  "openWorkLibrary" | "onOpenTopic"
>;

function useLocateTopic({ activeTopic, workspace, prefs, onLocateTopic }: TopicChatSlotProps) {
  const request = useRef(0);
  const enabled = Boolean(onLocateTopic);
  // Leaving the topic or hiding the sidebar cancels the reveal, but not the shared archive load.
  useLayoutEffect(() => () => {
    request.current++;
  }, [activeTopic.id, activeTopic.archived, enabled]);
  useLayoutEffect(() => {
    if (prefs.sidebarCollapsed) request.current++;
  }, [prefs.sidebarCollapsed]);

  if (!onLocateTopic) return undefined;
  return async () => {
    if (!activeTopic.archived) return onLocateTopic(activeTopic);
    const serial = ++request.current;
    toast.dismiss("sidebar:locate-archive");
    const archived = await workspace.ensureArchivedTopicsLoaded();
    if (serial !== request.current) return;
    const target = archived.find((t) => t.id === activeTopic.id);
    if (target) return onLocateTopic(target);
    toast.info(prefs.i18nCtxValue.L("未找到归档话题，请重试", "Archived topic unavailable. Try again."), {
      id: "sidebar:locate-archive", placement: "below-topbar",
    });
  };
}

function buildTopicChatHandlers(
  props: TopicChatSlotProps,
  resolvedMessagesRef: React.RefObject<readonly import("../../lib/api").Message[]>,
  activeTopicIdRef: React.RefObject<string>,
) {
  const { activeTopic, workspace, prefs, modals, extras, workbench, stream, worktrees } = props;
  return {
    scenePane: getScenePane(activeTopic.id, workbench, extras),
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
      await postTopicMessageWithOptimistic({
        topicId: targetTopicId,
        activeTopicIdRef,
        resolvedMessagesRef,
        senderName: prefs.userProfile.name,
        content,
        attachmentIds: attachmentIds ?? [],
        delivery,
        quote,
        attachments,
        onSettled: (res) => stream.applySentResult(targetTopicId, res),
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
    threadPane: ReturnType<typeof useSocialThreadPane>;
    onSocialSelectTopic: (topicId: string) => void;
    onOpenGroupInvite: () => void;
    onOpenGroupSafetySettings: () => void;
    onTightenGroupWakePolicy: (groupId: string) => Promise<void>;
    onTightenFriendPolicy: (deviceId: string) => Promise<void>;
  },
) {
  const {
    activeTopic, activeTopicWorks, approvalsById, workspace, prefs, modals, extras, workbench, stream, worktrees,
    actions, openTopicById, activeGroup, threadPane, onSocialSelectTopic, onOpenGroupInvite,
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
  const onLocateTopic = useLocateTopic(props);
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
      sceneOpen={h.scenePane.open}
      openWorkbenchTabCount={h.scenePane.tabCount}
      onOpenFileTab={(fileRef) =>
        workbench.openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
      }
      onToggleScene={h.scenePane.toggle}
      onOpenFilesPanel={h.onOpenFilesPanel}
      onAttachRefProject={actions.handleAttachRefProject}
      onAttachRefPath={actions.handleAttachRefPath}
      onRemoveProject={actions.handleRemoveProject}
      onDeleteProject={actions.handleDeleteProject}
      onSetPrimaryProject={actions.handleSetPrimaryProject}
      onRenameTopic={handleRename}
      onLocateTopic={onLocateTopic}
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
      onSelectTopic={threadPane.isSocial ? onSocialSelectTopic : openTopicById}
      works={workspace.works}
      onOpenWork={workbench.openWorkView}
      worktreeRepos={worktrees.worktreeRepos}
      onSyncWorktrees={worktrees.syncWorktrees}
      onBrowseWorktree={h.onBrowseWorktree}
      onRemoveWorktrees={worktrees.handleRemoveWorktrees}
      onRequestHarnessLogin={(req) => modals.setLoginRequest(req)}
      allTopics={workspace.topics}
      onSpawnSubtopic={
        isCompanionActiveTopic
          ? undefined
          : threadPane.isSocial
            ? async (opts) => threadPane.spawnPrivateThread(opts)
            : async (opts) => actions.handleSpawnSubtopic(activeTopic, opts)
      }
      onDetachTopic={async () => actions.handleDetachTopic(activeTopic)}
      companionSnapshot={isCompanionActiveTopic ? extras.companion : null}
      friendsSnapshot={extras.friendsSnapshot}
      openingFriendDeviceId={props.openingFriendDeviceId}
      onOpenFriendChat={props.onOpenFriendChat}
      onTightenFriendPolicy={onTightenFriendPolicy}
      groupCtx={
        effectiveGroup
          ? {
              group: effectiveGroup,
              myDeviceId: activeGroupMyId,
              friends: extras.friendsSnapshot?.friends,
              showRailToggle: props.showSocialRailToggle,
              onToggleRail: props.onToggleSocialRail,
              privateThreadOpen: threadPane.open,
              privateThreadCount: threadPane.derivedCount,
              privateThreadWorking: threadPane.derivedWorking,
              onTogglePrivateThread: threadPane.isSocial ? threadPane.toggleThread : undefined,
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
  );
}

export function TopicWorkbenchPane(props: TopicWorkbenchPaneProps) {
  const {
    activeTopic, workspace, prefs, extras, workbench,
    openTopicById, openWorkLibrary, onChatCanvasMounted,
    socialRailVisible = true, onSocialThreadOpenChange,
  } = props;
  const { L } = prefs.i18nCtxValue;
  const outerTopicLinks = useTopicLinkContext();
  const [groupInviteOpen, setGroupInviteOpen] = useState(false);
  const [groupFocusSafetyTick, setGroupFocusSafetyTick] = useState(0);

  useLayoutEffect(() => {
    onChatCanvasMounted?.(activeTopic.id);
    return () => onChatCanvasMounted?.(null, activeTopic.id);
  }, [activeTopic.id, onChatCanvasMounted]);

  const activeGroupId = isGroupTopic(activeTopic) ? groupIdFromTopic(activeTopic) : "";
  const activeGroup = activeGroupId
    ? (extras.groupsSnapshot?.groups.find((g) => g.id === activeGroupId) ?? null)
    : null;
  const myDeviceId = extras.groupsSnapshot?.myDeviceId ?? extras.friendsSnapshot?.deviceId ?? "";

  const closeInspectorOrScene = useCallback(() => {
    workbench.setSceneExpanded(false);
    workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
  }, [workbench, activeTopic.id]);
  const focusLeftComposer = useCallback(() => workbench.setFocusComposerTick((t) => t + 1), [workbench]);

  const threadPane = useSocialThreadPane({
    activeTopic,
    activeGroup,
    myDeviceId,
    friends: extras.friendsSnapshot?.friends,
    allTopics: workspace.topics,
    topicsRef: workspace.topicsRef,
    knownTopicsRef: workspace.knownTopicsRef,
    viewportWidth: prefs.viewportWidth,
    railVisible: socialRailVisible,
    socialRailWidth: props.socialRailWidth,
    sceneOpen: workbench.sceneOpen,
    openTopicById,
    onUpdateKnownTopic: workspace.updateKnownTopic,
    onRefreshTopics: workspace.refreshTopics,
    onCloseInspectorOrScene: closeInspectorOrScene,
    onFocusLeftComposer: focusLeftComposer,
    onOpenStateChange: onSocialThreadOpenChange,
    preferredThreadHint: props.preferredSocialThreadHint,
  });

  const socialTopicLinkValue = useMemo(
    () =>
      threadPane.isSocial
        ? { ...outerTopicLinks, onSelectTopic: (targetId: string) => threadPane.handleSocialSelectTopic(targetId) }
        : outerTopicLinks,
    [threadPane.isSocial, outerTopicLinks, threadPane.handleSocialSelectTopic],
  );

  const handleOpenGroupSafetySettings = () => {
    threadPane.closeThread();
    workbench.setSceneExpanded(false);
    if (workbench.activeWorkbenchTab) workbench.selectWorkbenchTab(activeTopic.id, undefined);
    workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, true));
    setGroupFocusSafetyTick((n) => n + 1);
  };

  const handleTightenGroupWakePolicy = async (groupId: string) => {
    const updated = await api.updateGroup(groupId, { wakePolicy: "confirm" });
    extras.setGroupsSnapshot((prev) =>
      prev ? { ...prev, groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)) } : prev,
    );
    toast.success(L("已切回「每次先提示再运行」", "Switched to \"Ask before running\""));
  };

  const handleTightenFriendPolicy = async (deviceId: string) => {
    extras.setFriendsSnapshot(await api.updateFriend(deviceId, { replyPolicy: "ask_before_send" }));
    toast.success(L("已切回「发送前问我」", "Switched to \"Ask before sending\""));
  };

  return (
    <FeedbackDraftOpenerContext.Provider
      value={{
        openPrefill: props.modals.openFeedbackWithPrefill,
        openFeedbackTab: () => props.modals.openSettingsTab("feedback"),
      }}
    >
      <EvolutionDetailOpenerContext.Provider value={props.modals.setEvolutionDetail}>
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
                const wt = repo.worktrees.find((w) => !w.isMain && !w.prunable && isPathUnderRoot(absPath, w.path));
                if (wt) {
                  matchedDerived = { projectId: repo.projectId, path: wt.path, branch: wt.branch, dirName: wt.dirName };
                  break;
                }
              }
              if (matchedDerived) props.worktrees.setBrowseWorktree(matchedDerived);
              else if (props.worktrees.browseWorktree && activeTopic.projects.some((p) => isPathUnderRoot(absPath, p.path))) {
                props.worktrees.setBrowseWorktree(null);
              }
              workbench.setSceneExpanded(false);
              workbench.applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(selectTab(curr), true));
              workbench.setRevealTreeTarget((prev) => ({ path: absPath, seq: (prev?.seq ?? 0) + 1 }));
            }}
          >
            <TopicLinkProvider value={socialTopicLinkValue}>
              <OpenVisualContext.Provider value={workbench.openVisualTab}>
                <InboxFeedback.Provider value={workbench.feedback}>
                  <TopicChatSlot
                    {...props}
                    activeGroup={activeGroup}
                    threadPane={threadPane}
                    onSocialSelectTopic={threadPane.handleSocialSelectTopic}
                    onOpenGroupInvite={() => setGroupInviteOpen(true)}
                    onOpenGroupSafetySettings={handleOpenGroupSafetySettings}
                    onTightenGroupWakePolicy={handleTightenGroupWakePolicy}
                    onTightenFriendPolicy={handleTightenFriendPolicy}
                  />
                </InboxFeedback.Provider>
              </OpenVisualContext.Provider>
            </TopicLinkProvider>
            <TopicRightPaneSlot
              props={props}
              activeGroup={activeGroup}
              threadPane={threadPane}
              groupFocusSafetyTick={groupFocusSafetyTick}
            />
            {groupInviteOpen && activeGroup && !isDirectFriendGroup(activeGroup, myDeviceId) && (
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
      </EvolutionDetailOpenerContext.Provider>
    </FeedbackDraftOpenerContext.Provider>
  );
}
