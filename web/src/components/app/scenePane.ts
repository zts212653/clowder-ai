import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import { setSceneOpen } from "../../lib/workbenchTabs";

/** The pane right of a chat: companion memory on the companion topic, otherwise group info or the workbench. */
export function getScenePane(
  topicId: string | null,
  workbench: ReturnType<typeof useTopicWorkbench>,
  extras: Pick<
    ReturnType<typeof useCompanionAndExtras>,
    "companion" | "companionPanelOpen" | "setCompanionPanelOpen"
  >,
) {
  const { showCompanion } = workbench;
  const open = showCompanion ? extras.companionPanelOpen : workbench.sceneOpen;
  const setOpen = (next: boolean) => {
    if (topicId) workbench.applyTopicWorkbench(topicId, (curr) => setSceneOpen(curr, next));
  };
  const close = () => {
    workbench.setSceneExpanded(false);
    // The workbench covers companion memory on that topic; closing it must not reveal the memory pane.
    if (topicId && extras.companion?.config.topicId === topicId) extras.setCompanionPanelOpen(false);
    setOpen(false);
    workbench.setRefPickerOpen(false);
  };
  return {
    open,
    tabCount: showCompanion ? 0 : workbench.workbenchTabs.length,
    close,
    toggle: () => {
      if (open) close();
      else if (showCompanion) extras.setCompanionPanelOpen(true);
      else setOpen(true);
    },
  };
}
