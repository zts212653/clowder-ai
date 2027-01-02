import { Suspense, lazy, type ReactNode } from "react";
import { api, type CatGroupView } from "../../lib/api";
import { buildLoopMarkdownLink } from "../../lib/loopLink";
import { SCENE_OVERLAY_BREAKPOINT_PX, SCENE_WIDTH_SPEC } from "../../lib/paneWidth";
import {
  makeFileCenterTab,
  makeWorkCenterTab,
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen as setWorkbenchSceneOpen,
} from "../../lib/workbenchTabs";
import type { useSocialThreadPane } from "../../hooks/useSocialThreadPane";
import { DockPane } from "../../ui/DockPane";
import { PaneResizer } from "../../ui/PaneResizer";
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
const TopicSceneSlot = lazy(() =>
  import("./TopicSceneSlot").then((m) => ({ default: m.TopicSceneSlot })),
);

function renderCompanionRightPane(props: TopicWorkbenchPaneProps) {
  const { activeTopic, workspace, prefs, modals, extras, workbench, onOpenTopic } = props;
  const { L } = prefs.i18nCtxValue;
  if (!extras.companion) return null;
  const applyBrowseWidth = (px: number, persist: boolean) => {
    const ratio = sceneWidthRatioFromWidth(px, prefs.viewportWidth);
    workbench.applyTopicWorkbench(activeTopic.id, (curr) => setBrowseWidthRatio(curr, ratio), persist);
  };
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
            onChange={(next) => applyBrowseWidth(next, false)}
            onCommit={(finalWidth) => applyBrowseWidth(finalWidth, true)}
            onReset={() => applyBrowseWidth(SCENE_WIDTH_SPEC.defaultWidth, true)}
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
  const { activeTopic, workspace, prefs, modals, extras, workbench, stream, openTopicById } = props;

  const isSceneOverlay = prefs.viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX;
  const isGroupOverlay = prefs.viewportWidth <= 1080;

  let open = false;
  let size: number | undefined;
  let overlay = false;
  let expanded = false;
  let content: ReactNode = null;

  if (threadPane.open) {
    open = true;
    size = threadPane.overlay ? Math.min(360, prefs.viewportWidth) : threadPane.effectiveWidth;
    overlay = threadPane.overlay;
    content = (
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
          overlay={threadPane.overlay}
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
  } else if (workbench.showCompanion && extras.companion) {
    open = extras.companionPanelOpen;
    size = workbench.effectiveSceneWidth;
    overlay = isSceneOverlay;
    if (open) content = renderCompanionRightPane(props);
  } else if (activeGroup && !workbench.activeWorkbenchTab) {
    open = workbench.sceneOpen;
    overlay = isGroupOverlay;
    if (open) {
      content = (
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
  } else {
    open = workbench.sceneOpen;
    size = workbench.effectiveSceneWidth;
    overlay = isSceneOverlay;
    expanded = Boolean(workbench.sceneExpanded && workbench.isViewingWorkbenchTab);
    if (open) {
      content = (
        <Suspense fallback={null}>
          <TopicSceneSlot {...props} />
        </Suspense>
      );
    }
  }

  return (
    <DockPane open={open} side="right" size={size} overlay={overlay} expanded={expanded}>
      {content}
    </DockPane>
  );
}
