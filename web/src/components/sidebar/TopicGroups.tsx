import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type GroupChanges,
  type GroupResult,
  type Project,
  type SuggestTask,
  type Topic,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { toast as globalToast } from "../../lib/toast";
import {
  findFolderUnreadSummary,
  getPrimaryProjectId,
  type FolderTopicIndicators,
  type SidebarProjectGroup,
} from "../../lib/sidebarView";
import { autoGroupToast } from "../../lib/smartGroups";
import type { SmartContext } from "./SmartGroups";
import type { BatchState } from "./TopicGroupBatchList";

const TopicGroupBatchList = lazy(() =>
  import("./TopicGroupBatchList").then((m) => ({ default: m.TopicGroupBatchList })),
);
const TopicGroupPopup = lazy(() =>
  import("./TopicGroupPopup").then((m) => ({ default: m.TopicGroupPopup })),
);
import {
  SuggestProgressButton,
  TopicGroupActionButton,
  TopicGroupSection,
  TopicGroupsOverlay,
  type SectionDragConfig,
  type TopicGroupPanel,
  type TopicGroupToastState,
} from "./TopicGroupsViews";
import "./TopicGroups.css";

export type { SectionDragConfig };

type SaveGroupsFn = (
  project: Project,
  method: string,
  data: GroupChanges | { name: string } | { fromName: string; toName: string },
  target?: string,
  undo?: boolean,
  opts?: { skipExpand?: boolean; toastOnError?: boolean; successText?: string },
) => Promise<void>;

function applySuggestTaskState(
  prev: Record<string, SuggestTask>,
  id: string,
  v?: SuggestTask,
): Record<string, SuggestTask> {
  const next = { ...prev };
  if (!v || v.status === "canceled" || v.status === "idle") delete next[id];
  else next[id] = v;
  return next;
}

function useSuggestTasks(
  setToast: (next?: TopicGroupToastState) => void,
) {
  const [smart, setSmart] = useState<Project>();
  const [tasks, setTasks] = useState<Record<string, SuggestTask>>({});
  const update = useCallback((id: string, v?: SuggestTask) => {
    setTasks((prev) => applySuggestTaskState(prev, id, v));
  }, []);

  useEffect(() => {
    let disposed = false;
    const off = subscribeGlobalEvents({
      onSuggestUpdated: ({ projectId }) => {
        void api.getSuggestGroupsStatus(projectId).then((task) => {
          if (!disposed) update(projectId, task);
        }).catch(() => {});
      },
    });
    return () => {
      disposed = true;
      off();
    };
  }, [update]);

  async function openSmart(project: Project) {
    try {
      update(project.id, await api.getSuggestGroupsStatus(project.id));
      setSmart(project);
    } catch (e) {
      setToast({ text: String(e), isError: true });
    }
  }

  return { smart, setSmart, tasks, update, openSmart };
}

function useTopicGroupPanelState(L: (zh: string, en: string) => string) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [panel, setPanel] = useState<TopicGroupPanel>();
  const [batch, setBatch] = useState<BatchState>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const setToast = useCallback((next?: TopicGroupToastState) => {
    if (!next) {
      globalToast.dismiss("topic-groups-toast");
      return;
    }
    const opts = {
      id: "topic-groups-toast",
      durationMs: next.undo ? 8000 : next.isError ? 5500 : 2800,
      action: next.undo ? { label: L("撤销", "Undo"), onClick: next.undo } : undefined,
    };
    if (next.isError) globalToast.error(next.text, opts);
    else globalToast.success(next.text, opts);
  }, [L]);

  const open = useCallback((next?: TopicGroupPanel, restoreFocus = false) => {
    setPanel(next);
    setError("");
    if (!next && restoreFocus && triggerRef.current) {
      const el = triggerRef.current;
      window.requestAnimationFrame(() => el.focus());
    }
  }, []);

  useEffect(() => {
    if (panel?.mode !== "edit" || !panel.name) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") open(undefined, true);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [panel, open]);

  return { triggerRef, panel, batch, setBatch, setToast, error, setError, busy, setBusy, open };
}

function useTopicGroupSave({
  ui,
  smart,
  setSmart,
  updateTask,
  sync,
  expand,
  onDeleteProject,
  L,
}: {
  ui: ReturnType<typeof useTopicGroupPanelState>;
  smart?: Project;
  setSmart: React.Dispatch<React.SetStateAction<Project | undefined>>;
  updateTask: (id: string, v?: SuggestTask) => void;
  sync: (result: Project | GroupResult) => void;
  expand: (id: string, name: string) => void;
  onDeleteProject?: (project: Project) => Promise<void>;
  L: (zh: string, en: string) => string;
}) {
  async function deleteProject(project: Project) {
    if (ui.busy || !onDeleteProject) return;
    ui.setBusy(true);
    ui.setError("");
    ui.setToast(undefined);
    try {
      await onDeleteProject(project);
      ui.open();
      if (smart?.id === project.id) setSmart(undefined);
      if (ui.batch?.project.id === project.id) ui.setBatch(undefined);
      updateTask(project.id);
      ui.setToast({
        text: L(
          `已移除项目「${project.name}」登记`,
          `Removed "${project.name}" from project list`,
        ),
      });
    } catch {
      ui.setError(L("移除失败，请重试", "Remove failed. Retry."));
    } finally {
      ui.setBusy(false);
    }
  }

  const save: SaveGroupsFn = async (project, method, data, target = "", undo = false, opts) => {
    if (ui.busy) return;
    ui.setBusy(true);
    ui.setError("");
    ui.setToast(undefined);
    try {
      const result = await api.changeGroups(project.id, method, data);
      sync(result);
      if (!undo) {
        ui.open();
        if (smart) updateTask(smart.id);
        setSmart(undefined);
        ui.setBatch(undefined);
        if (!opts?.skipExpand) expand(project.id, target);
      }
      ui.setToast({
        text: undo ? L("已撤销", "Undone") : (opts?.successText ?? L("已更新分组", "Groups updated")),
        undo:
          !undo && "previous" in result && Object.keys(result.previous).length > 0
            ? () =>
                void save(project, "apply", result.previous, "", true, {
                  skipExpand: opts?.skipExpand,
                  toastOnError: true,
                })
            : undefined,
      });
    } catch (e) {
      const message = String(e).includes("Group changed")
        ? L(
            "分组顺序或归属已变化，已保留当前状态",
            "Group order or membership changed. Kept current state.",
          )
        : L("保存失败，请重试", "Save failed. Retry.");
      if (undo || opts?.toastOnError || (!ui.panel && !ui.batch)) {
        ui.setToast({ text: message, isError: true });
      } else {
        ui.setError(message);
      }
    } finally {
      ui.setBusy(false);
    }
  };

  return { deleteProject, save };
}

function createGroupMoveHandlers({
  latest,
  open,
  save,
  L,
}: {
  latest: (project: Project) => Project;
  open: (next?: TopicGroupPanel, restoreFocus?: boolean) => void;
  save: SaveGroupsFn;
  L: (zh: string, en: string) => string;
}) {
  function saveGroupOrder(project: Project, nextOrder: string[]) {
    const live = latest(project);
    const currentOrder = live.topicGroups ?? [];
    if (
      nextOrder.length !== currentOrder.length ||
      nextOrder.every((g, i) => g === currentOrder[i])
    ) {
      return;
    }
    void save(live, "apply", { order: nextOrder, expectedOrder: currentOrder }, "", false, {
      skipExpand: true,
      toastOnError: true,
      successText: L("已更新分组顺序", "Group order updated"),
    });
  }

  function moveGroupStep(project: Project, name: string, delta: -1 | 1) {
    const live = latest(project);
    const order = [...(live.topicGroups ?? [])];
    const idx = order.indexOf(name);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= order.length) return;
    [order[idx], order[target]] = [order[target], order[idx]];
    open(undefined, true);
    saveGroupOrder(live, order);
  }

  function move(project: Project, topics: Topic[], name: string, create = false) {
    void save(
      project,
      "apply",
      {
        addGroups: create ? [name] : [],
        assignments: topics.map((t) => ({
          topicId: t.id,
          groupName: name,
          expectedGroupName: t.groupName ?? "",
        })),
      },
      name,
      false,
      { skipExpand: name === "", toastOnError: true },
    );
  }

  function moveTopicToGroup(project: Project, topic: Topic, targetGroup: string) {
    if ((topic.groupName ?? "") === targetGroup) return;
    void save(
      latest(project),
      "apply",
      {
        assignments: [
          {
            topicId: topic.id,
            groupName: targetGroup,
            expectedGroupName: topic.groupName ?? "",
          },
        ],
      },
      targetGroup,
      false,
      {
        skipExpand: targetGroup === "",
        toastOnError: true,
        successText: targetGroup
          ? L(`已移入「${targetGroup}」`, `Moved to "${targetGroup}"`)
          : L("已移出到未分组", "Moved to ungrouped"),
      },
    );
  }

  return { saveGroupOrder, moveGroupStep, move, moveTopicToGroup };
}

function buildTopicGroupRenderers({
  ui,
  pool,
  projectGroups,
  latest,
  hasTopics,
  organize,
  openSmart,
  deleteProject,
  markFolderRead,
  save,
  moveGroupStep,
  move,
  canDeleteProject,
  canMarkRead,
}: {
  ui: ReturnType<typeof useTopicGroupPanelState>;
  pool: Topic[];
  projectGroups: SidebarProjectGroup[];
  latest: (project: Project) => Project;
  hasTopics: (project: Project) => boolean;
  organize: (project: Project, target?: string, ids?: string[]) => void;
  openSmart: (project: Project) => Promise<void>;
  deleteProject: (project: Project) => Promise<void>;
  markFolderRead: (topicIds: string[]) => Promise<void>;
  save: SaveGroupsFn;
  moveGroupStep: (project: Project, name: string, delta: -1 | 1) => void;
  move: (project: Project, topics: Topic[], name: string, create?: boolean) => void;
  canDeleteProject: boolean;
  canMarkRead: boolean;
}) {
  const renameGroup = (proj: Project, fromName: string, toName: string) =>
    void save(proj, "PATCH", { fromName, toName }, toName);
  const createGroup = (proj: Project, n: string) => void save(proj, "POST", { name: n }, n);

  const isMenuOpen = (projectId: string, groupName?: string) =>
    Boolean(
      ui.panel &&
        ui.panel.mode !== "edit" &&
        ui.panel.project?.id === projectId &&
        (ui.panel.name ?? "") === (groupName ?? ""),
    );

  const actions = (project: Project, name?: string) => (
    <TopicGroupActionButton
      project={project}
      name={name}
      expanded={isMenuOpen(project.id, name)}
      triggerRef={ui.triggerRef}
      onOpenPanel={(next) => ui.open(next)}
    />
  );

  const openFolderMenu = (project: Project | undefined, x: number, y: number) => {
    if (project) {
      ui.open({ project, mode: "actions", x, y });
    } else if (canMarkRead) {
      ui.open({ mode: "actions", x, y });
    }
  };

  const section = (
    project: Project,
    name: string,
    topics: Topic[],
    closed: boolean,
    toggle: () => void,
    children: React.ReactNode,
    pinnedCount = 0,
    onJumpToPinned?: (targetTopicId?: string) => void,
    firstPinnedTopicId?: string,
    dragCfg?: SectionDragConfig,
    indicators?: FolderTopicIndicators,
  ) => (
    <TopicGroupSection
      key={name}
      project={project}
      name={name}
      topics={topics}
      closed={closed}
      toggle={toggle}
      pinnedCount={pinnedCount}
      onJumpToPinned={onJumpToPinned}
      firstPinnedTopicId={firstPinnedTopicId}
      dragCfg={dragCfg}
      indicators={indicators}
      editingPanel={
        ui.panel?.mode === "edit" && ui.panel.name === name && ui.panel.project.id === project.id
          ? ui.panel
          : undefined
      }
      error={ui.error}
      busy={ui.busy}
      hasProjectTopics={hasTopics(project)}
      menuOpen={isMenuOpen(project.id, name)}
      actionButton={actions(project, name)}
      onOpenContextMenu={(e) => {
        e.preventDefault();
        ui.open({ project, name, mode: "actions", x: e.clientX, y: e.clientY });
      }}
      onCloseEdit={() => ui.open(undefined, true)}
      onMoveCreate={(proj, ts, n) => move(proj, ts, n, true)}
      onRenameGroup={renameGroup}
      onCreateGroup={createGroup}
      onOrganize={() => organize(project, name)}
    >
      {children}
    </TopicGroupSection>
  );

  const panelProject = ui.panel?.project ? latest(ui.panel.project) : undefined;
  const popupNode =
    ui.panel && !(ui.panel.mode === "edit" && ui.panel.name) ? (
      <Suspense fallback={null}>
        <TopicGroupPopup
          panel={ui.panel}
          project={panelProject}
          pool={pool}
          unreadSummary={findFolderUnreadSummary(projectGroups, panelProject?.id, ui.panel.name)}
          busy={ui.busy}
          error={ui.error}
          hasProjectTopics={panelProject ? hasTopics(panelProject) : false}
          canDeleteProject={canDeleteProject}
          onOpen={ui.open}
          onMarkAllRead={canMarkRead ? (ids) => void markFolderRead(ids) : undefined}
          onMoveGroupStep={moveGroupStep}
          onOrganize={(proj) => organize(proj)}
          onOpenSmart={(proj) => void openSmart(proj)}
          onDeleteProject={(proj) => void deleteProject(proj)}
          onDissolveGroup={(proj, n) => void save(proj, "DELETE", { name: n })}
          onMove={move}
          onRenameGroup={renameGroup}
          onCreateGroup={createGroup}
        />
      </Suspense>
    ) : null;

  return { actions, isMenuOpen, openFolderMenu, section, popupNode };
}

export function useTopicGroups(
  items: Topic[],
  pool: Topic[],
  projects: Project[],
  projectGroups: SidebarProjectGroup[],
  context: SmartContext,
  sync: (result: Project | GroupResult) => void,
  newTopic: (id: string) => void,
  expand: (id: string, name: string) => void,
  onDeleteProject?: (project: Project) => Promise<void>,
  onMarkTopicsRead?: (topicIds: string[]) => Promise<Topic[] | void> | void,
) {
  const { L } = useI18n();
  const ui = useTopicGroupPanelState(L);
  const { smart, setSmart, tasks, update, openSmart } = useSuggestTasks(ui.setToast);

  const latest = (project: Project) => projects.find((p) => p.id === project.id) ?? project;
  const hasTopics = (project: Project) => pool.some((t) => getPrimaryProjectId(t) === project.id);

  function organize(project: Project, target?: string, ids: string[] = []) {
    ui.open();
    ui.setToast(undefined);
    if (!hasTopics(project)) {
      newTopic(project.id);
      return;
    }
    ui.setBatch({ project, target, ids });
  }

  async function markFolderRead(topicIds: string[]) {
    if (ui.busy || !onMarkTopicsRead || topicIds.length === 0) return;
    ui.setBusy(true);
    ui.setError("");
    ui.setToast(undefined);
    ui.open(undefined, true);
    try {
      const updated = await onMarkTopicsRead(topicIds);
      const count = Array.isArray(updated) ? updated.length : topicIds.length;
      if (count > 0) {
        ui.setToast({
          text: L(
            `已将 ${count} 个话题标记为已读`,
            `Marked ${count} ${count === 1 ? "topic" : "topics"} as read`,
          ),
        });
      }
    } catch {
      ui.setToast({
        text: L("标记已读失败，请重试", "Failed to mark as read. Retry."),
        isError: true,
      });
    } finally {
      ui.setBusy(false);
    }
  }

  const { deleteProject, save } = useTopicGroupSave({
    ui,
    smart,
    setSmart,
    updateTask: update,
    sync,
    expand,
    onDeleteProject,
    L,
  });
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; }, [save]);
  const { setToast } = ui;
  useEffect(() => subscribeGlobalEvents({
    onGroupsChanged(result) {
      const toast = autoGroupToast(result, L, (changes, options) => {
        void saveRef.current(result.project, "apply", changes, "", true, options);
      });
      if (toast) setToast(toast);
    },
  }), [L, setToast]);

  const { saveGroupOrder, moveGroupStep, move, moveTopicToGroup } = createGroupMoveHandlers({
    latest,
    open: ui.open,
    save,
    L,
  });
  const { actions, isMenuOpen, openFolderMenu, section, popupNode } = buildTopicGroupRenderers({
    ui,
    pool,
    projectGroups,
    latest,
    hasTopics,
    organize,
    openSmart,
    deleteProject,
    markFolderRead,
    save,
    moveGroupStep,
    move,
    canDeleteProject: Boolean(onDeleteProject),
    canMarkRead: Boolean(onMarkTopicsRead),
  });

  const activeBatchProject = ui.batch ? latest(ui.batch.project) : undefined;
  const rows = activeBatchProject
    ? items.filter((t) => getPrimaryProjectId(t) === activeBatchProject.id)
    : [];

  return {
    progress(project: Project) {
      const v = tasks[project.id];
      return v ? <SuggestProgressButton task={v} onClick={() => void openSmart(project)} /> : null;
    },
    actions,
    isMenuOpen,
    openFolderMenu,
    section,
    batchList: ui.batch && activeBatchProject && (
      <Suspense fallback={null}>
        <TopicGroupBatchList
          batch={ui.batch}
          project={activeBatchProject}
          rows={rows}
          pool={pool}
          busy={ui.busy}
          error={ui.error}
          hasPanel={Boolean(ui.panel)}
          onChangeIds={(ids) => ui.setBatch({ ...ui.batch!, ids })}
          onMove={move}
          onOpenMove={(project, topics, x, y) => ui.open({ project, topics, mode: "move", x, y })}
          onClose={() => {
            ui.setBatch(undefined);
            ui.open();
          }}
        />
      </Suspense>
    ),
    saveGroupOrder,
    moveTopicToGroup,
    closePopup: ui.open,
    context: (t: Topic, organizeAll: boolean) => {
      const project = projects.find((p) => p.id === getPrimaryProjectId(t)) ?? t.projects[0];
      if (organizeAll) organize(project, undefined, [t.id]);
      else ui.open({ project, topics: [t], mode: "move", x: 16, y: innerHeight / 3 });
    },
    overlay: (
      <TopicGroupsOverlay
        smart={smart}
        smartProject={smart ? latest(smart) : undefined}
        smartTask={smart ? tasks[smart.id] : undefined}
        context={context}
        busy={ui.busy}
        error={ui.error}
        onUpdateTask={update}
        onClearError={() => ui.setError("")}
        onCloseSmart={() => {
          setSmart(undefined);
          ui.setError("");
        }}
        onNewSmartTopic={newTopic}
        onApplySmart={(proj, changes) =>
          void save(proj, "apply", changes, changes.assignments?.[0]?.groupName)
        }
        popupNode={popupNode}
      />
    ),
  };
}
