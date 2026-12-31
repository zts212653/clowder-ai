import { Suspense, lazy } from "react";
import { api, type CatGroupView } from "../../lib/api";
import { supportsEmbeddedBrowser } from "../../lib/desktopBridge";
import { buildLoopMarkdownLink } from "../../lib/loopLink";
import { SCENE_OVERLAY_BREAKPOINT_PX, SCENE_WIDTH_SPEC } from "../../lib/paneWidth";
import {
  makeFileCenterTab,
  makeWorkCenterTab,
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
} from "../../lib/workbenchTabs";
import type { useSocialThreadPane } from "../../hooks/useSocialThreadPane";
import { PaneResizer } from "../../ui/PaneResizer";
import { ScenePanel } from "../scene/ScenePanel";
import { SceneRunning } from "../scene/SceneRunning";
import { WorkbenchTabContent } from "./WorkbenchTabContent";
import type { TopicWorkbenchPaneProps } from "./TopicWorkbenchPane";

const CompanionPanel = lazy(() =>
  import("../CompanionPanel").then((m) => ({ default: m.CompanionPanel })),
);
const GroupInspectorPanel = lazy(() =>
  import("../groups/GroupInspectorPanel").then((m) => ({ default: m.GroupInspectorPanel })),
);
const SocialThreadPane = lazy(() =>
  import("./SocialThreadPane").then((m) => ({ default: m.SocialThreadPane })),
);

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

export function TopicRightPaneSlot({
  props,
  activeGroup,
  threadPane,
  groupFocusSafetyTick,
}: {
  props: TopicWorkbenchPaneProps;
  activeGroup: CatGroupView | null;
  threadPane: ReturnType<typeof useSocialThreadPane>;
  groupFocusSafetyTick: number;
}) {
  const { activeTopic, workspace, prefs, modals, extras, workbench, stream, openTopicById, onOpenTopic } = props;
  const { L } = prefs.i18nCtxValue;

  if (threadPane.open) {
    return (
      <Suspense fallback={null}>
        <SocialThreadPane
          socialTopic={activeTopic}
          socialChatTitle={threadPane.socialChatTitle}
          socialMessages={stream.resolvedTopicMessages}
          viewMode={threadPane.viewMode}
          derivedTopics={threadPane.derivedTopics}
          activeThreadTopic={threadPane.activeThreadTopic}
          allTopics={workspace.topics}
          hostOS={prefs.hostOS}
          windowFocused={props.windowFocused ?? true}
          manuallyUnreadTopicId={workspace.manuallyUnreadTopicId}
          width={threadPane.effectiveWidth}
          maxWidth={threadPane.maxWidth}
          spawning={threadPane.spawning}
          focusComposerTick={threadPane.focusThreadComposerTick}
          agents={workspace.agents}
          harnesses={extras.harnesses}
          works={workspace.works}
          approvalsById={props.approvalsById}
          replyFoldMode={prefs.replyFoldMode}
          onShowList={threadPane.openThreadList}
          onSelectThreadTopic={threadPane.handleSocialSelectTopic}
          onCreateThread={() => void threadPane.spawnPrivateThread()}
          onOpenInWorkspace={(tid) => openTopicById(tid)}
          onClose={threadPane.closeThread}
          onJumpToSocialMessage={(messageId) => workbench.requestFocusMessage(activeTopic.id, messageId)}
          onBringBackToChat={threadPane.bringBackToSocialChat}
          onFocusThreadComposer={threadPane.focusThreadComposer}
          onMarkReadIfVisible={workspace.markSecondaryTopicReadIfFocused}
          onTopicUpdated={workspace.updateKnownTopic}
          onTopicDeleted={(deletedId) => {
            workspace.removeKnownTopic(deletedId);
            threadPane.handleThreadTopicDeleted(deletedId);
          }}
          onResolveApproval={async (approvalId, body) => {
            const settled = await api.resolveApproval(approvalId, body);
            workspace.upsertApproval(settled);
            return settled;
          }}
          onOpenWorkLibrary={props.openWorkLibrary}
          onOpenFileInWorkspace={(threadId, fileRef, projects) => {
            workbench.openWorkbenchTab(threadId, makeFileCenterTab(fileRef, projects));
            openTopicById(threadId);
          }}
          onRevealFileInWorkspace={(threadId, absPath) => {
            workbench.setSceneExpanded(false);
            workbench.applyTopicWorkbench(threadId, (curr) => setWorkbenchSceneOpen(selectTab(curr), true));
            workbench.setRevealTreeTarget((prev) => ({ path: absPath, seq: (prev?.seq ?? 0) + 1 }));
            openTopicById(threadId);
          }}
          onOpenVisualInWorkspace={(threadId, tab) => {
            workbench.openWorkbenchTab(threadId, tab);
            openTopicById(threadId);
          }}
          onOpenWorkInWorkspace={(threadId, workId, version, ref, approvalId) => {
            const work =
              workspace.works.find((w) => w.id === workId || w.slug === workId) ??
              (ref && { ...ref, id: workId, latestVersion: ref.version });
            workbench.openWorkbenchTab(
              threadId,
              makeWorkCenterTab(work ?? workId, version, approvalId && ref ? { approvalId, ref } : undefined),
            );
            openTopicById(threadId);
          }}
          onRequestHarnessLogin={(req) => modals.setLoginRequest(req)}
          onResizeWidth={threadPane.handleResizeWidth}
          onResetWidth={threadPane.handleResetWidth}
        />
      </Suspense>
    );
  }
  if (workbench.showCompanion && extras.companion) {
    if (!extras.companionPanelOpen) return null;
    return (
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
    );
  }
  if (activeGroup && !workbench.activeWorkbenchTab) {
    if (!workbench.sceneOpen) return null;
    return (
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
              prev ? { ...prev, groups: prev.groups.map((g) => (g.id === nextGroup.id ? nextGroup : g)) } : prev,
            );
          }}
          onMentionCat={(mentionText) => workbench.quoteInlineInChat(mentionText)}
          onLeftGroup={() => void workspace.refreshTopics()}
        />
      </Suspense>
    );
  }
  return workbench.sceneOpen ? <TopicSceneSlot {...props} /> : null;
}
