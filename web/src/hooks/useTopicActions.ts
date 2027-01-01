import { useCallback, useRef } from "react";
import {
  api,
  isCompanionDailyTopic,
  isSocialChatTopic,
  type Project,
  type Topic,
  type Work,
  type WorkVersion,
} from "../lib/api";
import { newTopicDraftKey, deleteTopicDraft, insertDraftInlineTokens } from "../lib/draftStore";
import { relayClient } from "../lib/relayClient";
import { tr } from "../lib/i18n";
import { purgeOptimisticMessagesForTopic } from "../lib/optimisticMessages";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import {
  beginReorderAttempt,
  createReorderRollbackTracker,
  restoreTopicSortOrders,
  settleReorderFailure,
  settleReorderSuccess,
} from "../lib/sidebarView";
import { toast } from "../lib/toast";
import { selectionAfterDelete, applyManualTopicOrder, compareTopics, mergeTopicsReorder, syncKnownTopicsSortOrder } from "../lib/topicFilter";
import { setPrimaryProject } from "../lib/topicProjects";
import { VIEW_CACHE_KEYS, deleteCached } from "../lib/viewCache";
import { workQuote } from "../lib/works";

export interface UseTopicActionsOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  topics: Topic[];
  topicsRef: React.RefObject<Topic[]>;
  knownTopicsRef: React.RefObject<Map<string, Topic>>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  updateKnownTopic: (updated: Topic) => void;
  removeKnownTopic: (topicId: string) => void;
  refreshTopics: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  removeTopicApprovals?: (topicId: string) => void;
  openTopicById: (id: string) => void;
  removeTopicWorkbenchState: (topicId: string) => void;
  onFocusComposer: () => void;
  onStartNewTopicDraft: () => void;
  onCloseInboxAndSettings: () => void;
}

function useTopicProjectActions(params: {
  knownTopicsRef: UseTopicActionsOptions["knownTopicsRef"];
  activeTopic: Topic | null;
  refreshProjects: () => Promise<void>;
  refreshTopics: () => Promise<void>;
  updateKnownTopic: (updated: Topic) => void;
}) {
  const { activeTopic, refreshProjects, refreshTopics, updateKnownTopic } = params;

  const handleRegisterProjectPath = useCallback(
    async (dirPath: string): Promise<Project> => {
      const p = await api.createProject({ path: dirPath });
      await refreshProjects();
      return p;
    },
    [refreshProjects],
  );

  const handleDeleteProject = useCallback(
    async (project: Project): Promise<void> => {
      await api.deleteProject(project.id);
      await Promise.all([refreshProjects(), refreshTopics()]);
    },
    [refreshProjects, refreshTopics],
  );

  const handleAttachRefProject = async (projectId: string) => {
    if (!activeTopic || activeTopic.projects.some((p) => p.id === projectId)) return;
    const nextIds = [...activeTopic.projects.map((p) => p.id), projectId];
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: nextIds }));
  };

  const handleAttachRefPath = async (dirPath: string) => {
    if (!activeTopic) return;
    const p = await handleRegisterProjectPath(dirPath);
    if (activeTopic.projects.some((x) => x.id === p.id)) return;
    const nextIds = [...activeTopic.projects.map((x) => x.id), p.id];
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: nextIds }));
  };

  const handleRemoveProject = async (projectId: string) => {
    if (!activeTopic) return;
    const nextIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: nextIds }));
  };

  const handleSetTopicPrimaryProject = (topic: Topic, projectId: string) =>
    setPrimaryProject(topic, projectId, updateKnownTopic, () => params.knownTopicsRef.current.get(topic.id));

  const handleSetPrimaryProject = async (projectId: string) => {
    if (!activeTopic || activeTopic.projects[0]?.id === projectId) return;
    const result = await handleSetTopicPrimaryProject(activeTopic, projectId).catch(() => undefined);
    if (!result) toast.error(tr("未能更换主项目，请核对后重试。", "Could not change the primary project. Check and retry."));
  };

  return {
    handleRegisterProjectPath,
    handleDeleteProject,
    handleAttachRefProject,
    handleAttachRefPath,
    handleRemoveProject,
    handleSetPrimaryProject,
    handleSetTopicPrimaryProject,
  };
}

interface TopicLifecycleActionsParams {
  activeTopicId: string | null;
  topics: Topic[];
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  updateKnownTopic: (updated: Topic) => void;
  removeKnownTopic: (topicId: string) => void;
  refreshTopics: () => Promise<void>;
  removeTopicApprovals?: (topicId: string) => void;
  openTopicById: (id: string) => void;
  removeTopicWorkbenchState: (topicId: string) => void;
}

function formatArchiveToastLabel(title: string, extraCount: number): string {
  if (extraCount <= 0) return tr(`已归档「${title}」`, `Archived "${title}"`);
  return tr(
    `已归档「${title}」及 ${extraCount} 个子话题`,
    `Archived "${title}" and ${extraCount} ${extraCount === 1 ? "subtopic" : "subtopics"}`,
  );
}

export function purgeDeletedTopicLocalCaches(topicId: string) {
  deleteCached(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`);
  deleteCached(`${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`);
  deleteTopicScrollSnapshot(topicId);
  deleteTopicDraft(topicId);
  purgeOptimisticMessagesForTopic(topicId);
}

function useTopicLifecycleActions(params: TopicLifecycleActionsParams) {
  const {
    activeTopicId, topics, setExternalTopic, setActiveTopicId,
    updateKnownTopic, removeKnownTopic, refreshTopics, removeTopicApprovals, openTopicById, removeTopicWorkbenchState,
  } = params;
  const archivedToastIdsRef = useRef<string[]>([]);

  const handleUnarchiveTopicsBatch = async (topicIds: string[], selectFirst = false) => {
    if (topicIds.length === 0) {
      archivedToastIdsRef.current = [];
      toast.dismiss("archive-toast");
      return;
    }
    const restored = await api.unarchiveTopicsBatch(topicIds);
    for (const tp of restored) updateKnownTopic(tp);
    archivedToastIdsRef.current = [];
    toast.dismiss("archive-toast");
    if (selectFirst && restored.length > 0) openTopicById(restored[0].id);
    await refreshTopics();
  };

  const handleArchiveTopic = async (topic: Topic) => {
    const res = await api.archiveTopicSubtree(topic.id);
    const archivedIds = res.archivedIds.length > 0 ? res.archivedIds : [topic.id];
    const archivedSet = new Set(archivedIds);
    const remaining = topics.filter((t) => !archivedSet.has(t.id));
    if (activeTopicId && archivedSet.has(activeTopicId)) {
      setExternalTopic(null);
      setActiveTopicId(selectionAfterDelete(remaining, topic.id));
    }
    archivedToastIdsRef.current = archivedIds;
    toast.info(formatArchiveToastLabel(topic.title, Math.max(0, archivedSet.size - 1)), {
      id: "archive-toast",
      durationMs: 5500,
      action: {
        label: tr("撤销", "Undo"),
        onClick: () => void handleUnarchiveTopicsBatch(archivedIds, true),
      },
    });
    await refreshTopics();
  };

  const handleUnarchiveTopic = async (topicId: string, selectAfter = false) => {
    const restored = await api.updateTopic(topicId, { archived: false });
    updateKnownTopic(restored);
    if (archivedToastIdsRef.current.includes(topicId)) {
      archivedToastIdsRef.current = [];
      toast.dismiss("archive-toast");
    }
    if (selectAfter) openTopicById(restored.id);
    await refreshTopics();
  };

  const handleSpawnSubtopic = async (
    sourceTopic: Topic,
    opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string },
  ) => {
    const parent = opts?.parentTopic ?? sourceTopic;
    if (isCompanionDailyTopic(parent)) return;
    const title = opts?.title?.trim() || tr("新子话题", "New subtopic");
    const res = await api.spawnSubtopic(parent.id, {
      title, autoTitle: true, sourceMessageId: opts?.sourceMessageId,
    });
    updateKnownTopic(res.topic);
    await refreshTopics();
    openTopicById(res.topic.id);
  };

  const handleDetachTopic = async (topic: Topic) => {
    updateKnownTopic(await api.setTopicParent(topic.id, ""));
    await refreshTopics();
  };

  const handleDeleteTopicPermanently = async (topicId: string) => {
    await api.deleteTopic(topicId);
    purgeDeletedTopicLocalCaches(topicId);
    removeTopicWorkbenchState(topicId);
    removeTopicApprovals?.(topicId);
    if (archivedToastIdsRef.current.includes(topicId)) {
      archivedToastIdsRef.current = [];
      toast.dismiss("archive-toast");
    }
    removeKnownTopic(topicId);
    setActiveTopicId((curr) =>
      curr === topicId ? selectionAfterDelete(topics, topicId) : curr,
    );
    await refreshTopics();
  };

  return {
    handleArchiveTopic, handleUnarchiveTopic, handleUnarchiveTopicsBatch,
    handleSpawnSubtopic, handleDetachTopic, handleDeleteTopicPermanently,
  };
}

function useTopicFeedbackAndQuoteActions({
  openTopicById,
  onFocusComposer,
  onStartNewTopicDraft,
  onCloseInboxAndSettings,
  updateKnownTopic,
  removeKnownTopic,
  refreshTopics,
}: Pick<
  UseTopicActionsOptions,
  | "openTopicById"
  | "onFocusComposer"
  | "onStartNewTopicDraft"
  | "onCloseInboxAndSettings"
  | "updateKnownTopic"
  | "removeKnownTopic"
  | "refreshTopics"
>) {
  const handleQuoteWork = useCallback(
    (w: Work, ver: WorkVersion) => {
      const refToken = workQuote(w, ver.version);
      if (!refToken) return;
      if (w.topicId) {
        insertDraftInlineTokens(w.topicId, [refToken]);
        openTopicById(w.topicId);
        onFocusComposer();
      } else {
        insertDraftInlineTokens(newTopicDraftKey(relayClient.getActiveHostId()), [refToken]);
        onStartNewTopicDraft();
      }
    },
    [openTopicById, onFocusComposer, onStartNewTopicDraft],
  );

  const handleFeedbackOpenTopic = useCallback(
    (topicId: string) => {
      openTopicById(topicId);
      onCloseInboxAndSettings();
    },
    [openTopicById, onCloseInboxAndSettings],
  );

  const handleFeedbackCreateAnalysisTopic = useCallback(
    async ({ agentId, title, prompt, projectIds }: { agentId: string; title: string; prompt: string; projectIds?: string[] }) => {
      const created = await api.createTopic({ title, projectIds, pinned: false, leadAgentId: agentId, preferredAgentIds: [agentId] });
      try {
        await api.postMessage(created.id, prompt);
      } catch (e) {
        try {
          await api.deleteTopic(created.id);
        } catch {
          // Best-effort cleanup; surface the original send error.
        }
        removeKnownTopic(created.id);
        throw e;
      }
      updateKnownTopic(created);
      await refreshTopics();
      return { id: created.id, title: created.title };
    },
    [refreshTopics, removeKnownTopic, updateKnownTopic],
  );

  return { handleQuoteWork, handleFeedbackOpenTopic, handleFeedbackCreateAnalysisTopic };
}

export function useTopicActions(options: UseTopicActionsOptions) {
  const {
    activeTopic, activeTopicId, topics, topicsRef, knownTopicsRef,
    setTopics, setExternalTopic, setActiveTopicId, updateKnownTopic, removeKnownTopic,
    refreshTopics, refreshProjects, removeTopicApprovals, openTopicById, removeTopicWorkbenchState,
  } = options;
  const reorderTrackerRef = useRef(createReorderRollbackTracker());

  const handleReorderTopics = useCallback(
    async (reorderedMainIds: string[]): Promise<boolean> => {
      const tracker = reorderTrackerRef.current;
      const seq = beginReorderAttempt(tracker, topicsRef.current);
      const fullOrder = applyManualTopicOrder(topicsRef.current, reorderedMainIds);
      const rankMap = new Map(fullOrder.map((id, idx) => [id, idx + 1]));
      setTopics((prev) =>
        [...prev]
          .map((t) => (rankMap.has(t.id) ? { ...t, sortOrder: rankMap.get(t.id)! } : t))
          .sort(compareTopics),
      );
      try {
        const saved = await api.reorderTopics(fullOrder);
        if (!settleReorderSuccess(tracker, seq, saved)) return true;
        syncKnownTopicsSortOrder(knownTopicsRef.current, saved);
        setTopics((prev) => mergeTopicsReorder(prev, saved));
        return true;
      } catch {
        const rollback = settleReorderFailure(tracker, seq);
        if (!rollback) return true;
        setTopics((prev) => restoreTopicSortOrders(prev, rollback));
        void refreshTopics();
        return false;
      }
    },
    [refreshTopics, topicsRef, knownTopicsRef, setTopics],
  );

  const feedbackAndQuote = useTopicFeedbackAndQuoteActions(options);
  const projectActions = useTopicProjectActions({
    activeTopic, knownTopicsRef, refreshProjects, refreshTopics, updateKnownTopic,
  });
  const lifecycleActions = useTopicLifecycleActions({
    activeTopicId, topics, setTopics, setExternalTopic, setActiveTopicId,
    updateKnownTopic, removeKnownTopic, refreshTopics, removeTopicApprovals, openTopicById, removeTopicWorkbenchState,
  });

  return {
    handleReorderTopics,
    ...feedbackAndQuote,
    ...projectActions,
    ...lifecycleActions,
  };
}

export function createTopicPinMuteHandlers(opts: {
  updateKnownTopic: (topic: Topic) => void;
  refreshTopics: () => Promise<void>;
  locateInSidebar: (topic: Topic) => void;
  L: (zh: string, en: string) => string;
}) {
  const { updateKnownTopic, refreshTopics, locateInSidebar, L } = opts;
  const handleTogglePin = async (t: Topic) => {
    try {
      const updated = await api.updateTopic(t.id, { pinned: !t.pinned });
      updateKnownTopic(updated);
      await refreshTopics();
      const isSocialChat = isSocialChatTopic(updated);
      const title = updated.pinned ? L("已置顶", "Pinned") : L("已取消置顶", "Unpinned");
      const label = updated.pinned && !isSocialChat ? L("去置顶区", "Go to Pinned") : L("定位", "Locate");
      toast.dismiss("sidebar:pin-toggle");
      toast.success(title, {
        id: "sidebar:pin-toggle",
        placement: "below-topbar",
        durationMs: isSocialChat ? 2600 : 5200,
        action: isSocialChat ? undefined : { label, onClick: () => locateInSidebar(updated) },
      });
    } catch {
      toast.dismiss("sidebar:pin-toggle");
      toast.error(L("置顶操作失败，请重试", "Failed to update pin. Retry."), {
        id: "sidebar:pin-toggle",
        placement: "below-topbar",
      });
    }
  };
  const handleToggleMuteTopic = async (t: Topic) => {
    try {
      const updated = await api.updateTopic(t.id, { muted: !t.muted });
      updateKnownTopic(updated);
      toast.dismiss("sidebar:mute-toggle");
      toast.success(
        updated.muted
          ? L("已开启消息免打扰", "Notifications muted")
          : L("已恢复消息提醒", "Notifications unmuted"),
        { id: "sidebar:mute-toggle", placement: "below-topbar", durationMs: 2400 },
      );
    } catch (err) {
      toast.dismiss("sidebar:mute-toggle");
      toast.error(
        err instanceof Error && err.message
          ? err.message
          : L("免打扰设置失败，请重试", "Failed to update mute setting. Retry."),
        { id: "sidebar:mute-toggle", placement: "below-topbar" },
      );
    }
  };
  return { handleTogglePin, handleToggleMuteTopic };
}
