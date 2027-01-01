import { useLayoutEffect, useRef } from "react";
import type { Topic } from "../lib/api";
import type { useAppPreferences } from "./useAppPreferences";
import type { useWorkspaceData } from "./useWorkspaceData";
import { toast } from "../lib/toast";

/** Reveals the open topic's row in the sidebar; undefined when no row matches what is open. */
export function useLocateTopic({ topic, workspace, prefs, locate }: {
  topic: Topic | null;
  workspace: Pick<ReturnType<typeof useWorkspaceData>, "ensureArchivedTopicsLoaded">;
  prefs: Pick<ReturnType<typeof useAppPreferences>, "sidebarCollapsed" | "i18nCtxValue">;
  locate: (topic: Topic) => void;
}) {
  const request = useRef(0);
  // Leaving the topic or hiding the sidebar cancels the reveal, but not the shared archive load.
  useLayoutEffect(() => () => {
    request.current++;
  }, [topic?.id, topic?.archived]);
  useLayoutEffect(() => {
    if (prefs.sidebarCollapsed) request.current++;
  }, [prefs.sidebarCollapsed]);

  if (!topic) return undefined;
  return async () => {
    if (!topic.archived) return locate(topic);
    const serial = ++request.current;
    toast.dismiss("sidebar:locate-archive");
    const archived = await workspace.ensureArchivedTopicsLoaded();
    if (serial !== request.current) return;
    const target = archived.find((t) => t.id === topic.id);
    if (target) return locate(target);
    toast.info(prefs.i18nCtxValue.L("未找到归档话题，请重试", "Archived topic unavailable. Try again."), {
      id: "sidebar:locate-archive", placement: "below-topbar",
    });
  };
}
