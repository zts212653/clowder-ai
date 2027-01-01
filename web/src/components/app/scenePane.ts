import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import { setSceneOpen } from "../../lib/workbenchTabs";

/** The pane right of a chat: companion memory on the companion topic, otherwise group info or the workbench. */
export function getScenePane(
  topicId: string | null,
  workbench: ReturnType<typeof useTopicWorkbench>,
  extras: Pick<ReturnType<typeof useCompanionAndExtras>, "companionPanelOpen" | "setCompanionPanelOpen">,
) {
  const { showCompanion } = workbench;
  return {
    open: showCompanion ? extras.companionPanelOpen : workbench.sceneOpen,
    tabCount: showCompanion ? 0 : workbench.workbenchTabs.length,
    toggle: () => {
      if (showCompanion) {
        extras.setCompanionPanelOpen((v) => !v);
        return;
      }
      if (!topicId) return;
      workbench.setSceneExpanded(false);
      workbench.applyTopicWorkbench(topicId, (curr) => setSceneOpen(curr, !curr.sceneOpen));
    },
  };
}
