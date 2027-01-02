import { supportsEmbeddedBrowser } from "../../lib/desktopBridge";
import { SCENE_WIDTH_SPEC } from "../../lib/paneWidth";
import {
  makeFileCenterTab,
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
} from "../../lib/workbenchTabs";
import { PaneResizer } from "../../ui/PaneResizer";
import { ScenePanel } from "../scene/ScenePanel";
import { SceneRunning } from "../scene/SceneRunning";
import { getScenePane } from "./scenePane";
import { WorkbenchTabContent } from "./WorkbenchTabContent";
import type { TopicWorkbenchPaneProps } from "./TopicWorkbenchPane";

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

export function TopicSceneSlot({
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
      onClose={getScenePane(activeTopic.id, workbench, extras).close}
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
