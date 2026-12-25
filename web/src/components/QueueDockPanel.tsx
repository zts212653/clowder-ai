import {
  ChevronDown,
  ChevronRight,
  GripVertical,
  Paperclip,
  Pause,
  Play,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type Attachment,
  type DispatchTargetAction,
  type QueueEntry,
  type QueueSourceType,
  type TopicQueueSnapshot,
} from "../lib/api";
import { queuePreview } from "../lib/handoffDisplay";
import { tr, useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import "./QueueDockPanel.css";

interface QueueDockPanelProps {
  topicId: string;
  queue: TopicQueueSnapshot | null;
  agents: Agent[];
  activeAgents: string[];
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onRecallDraft: (draft: { content: string; attachments?: Attachment[] }) => void;
  onError?: (text: string) => void;
}

function getSourceMeta(sourceType: QueueSourceType): { label: string; cls: string } {
  switch (sourceType) {
    case "user":
      return { label: tr("我", "You"), cls: "is-user" };
    case "schedule":
      return { label: tr("定时", "Schedule"), cls: "is-schedule" };
    case "event":
      return { label: tr("事件", "Event"), cls: "is-event" };
    case "handoff":
      return { label: tr("交接", "Handoff"), cls: "is-handoff" };
    case "system":
    default:
      return { label: tr("系统", "System"), cls: "is-user" };
  }
}

function formatQueueWaitHint(
  entry: QueueEntry,
  paused: boolean,
  activeSet: Set<string>,
  agentMap: Map<string, Agent>,
  L: (zh: string, en: string) => string,
): string {
  if (paused) return L("已暂停", "Paused");
  const targets = entry.pendingTargets ?? [];
  const busyTargets = targets.filter((id) => activeSet.has(id));
  if (busyTargets.length === 0) return L("就绪", "Ready");
  const names = busyTargets.map((id) => agentMap.get(id)?.displayName ?? id);
  if (names.length <= 2) return L(`等 ${names.join("·")}`, `Waiting for ${names.join(" · ")}`);
  return L(`等 ${names[0]} 等${names.length}位`, `Waiting for ${names[0]} +${names.length - 1}`);
}

interface QueueDockActionsArgs {
  topicId: string;
  queue: TopicQueueSnapshot | null;
  items: QueueEntry[];
  paused: boolean;
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onRecallDraft: (draft: { content: string; attachments?: Attachment[] }) => void;
  onError?: (text: string) => void;
  busyAction: "pause" | "clear" | null;
  setBusyAction: (next: "pause" | "clear" | null) => void;
  setBusyEntryId: (id: string | null) => void;
}

function useQueueEntryMutations({
  topicId,
  onQueueChange,
  onRecallDraft,
  onError,
  setBusyEntryId,
}: Pick<QueueDockActionsArgs, "topicId" | "onQueueChange" | "onRecallDraft" | "onError" | "setBusyEntryId">) {
  const { L } = useI18n();

  const handleDeleteOrRecall = async (entry: QueueEntry, recall: boolean) => {
    setBusyEntryId(entry.id);
    try {
      const res = await api.deleteTopicQueueEntry(topicId, entry.id, recall);
      onQueueChange(res.queue);
      if (recall && res.recalled) onRecallDraft(res.recalled);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    } finally {
      setBusyEntryId(null);
    }
  };

  const handleDispatchNow = async (entry: QueueEntry) => {
    const actions: DispatchTargetAction[] = (entry.pendingTargets ?? []).map((agentId) => ({
      agentId,
      mode: "now",
    }));
    if (actions.length === 0) return;
    setBusyEntryId(entry.id);
    try {
      const res = await api.dispatchTopicQueueEntry(topicId, entry.id, actions);
      onQueueChange(res.queue);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("立即插入失败", "Failed to send immediately"));
    } finally {
      setBusyEntryId(null);
    }
  };

  return { handleDeleteOrRecall, handleDispatchNow };
}

function useQueueDockActions(args: QueueDockActionsArgs) {
  const { topicId, queue, items, paused, onQueueChange, onError, busyAction, setBusyAction } = args;
  const { L } = useI18n();
  const entryMutations = useQueueEntryMutations(args);

  const handleReorder = async (fromId: string, toId: string) => {
    if (!queue || fromId === toId) return;
    const fromIdx = items.findIndex((i) => i.id === fromId);
    const toIdx = items.findIndex((i) => i.id === toId);
    if (fromIdx < 0 || toIdx < 0) return;

    const nextItems = [...items];
    const [moved] = nextItems.splice(fromIdx, 1);
    nextItems.splice(toIdx, 0, moved);

    const prevQueue = queue;
    onQueueChange({ ...queue, items: nextItems });
    try {
      const updated = await api.reorderTopicQueue(
        topicId,
        queue.revision,
        nextItems.map((i) => i.id),
      );
      onQueueChange(updated);
    } catch {
      onQueueChange(prevQueue);
      try {
        onQueueChange(await api.getTopicQueue(topicId));
      } catch {
        // ignore
      }
    }
  };

  const handleTogglePause = async () => {
    if (busyAction) return;
    setBusyAction("pause");
    try {
      const updated = await api.setTopicQueuePaused(
        topicId,
        !paused,
        !paused
          ? L("已手动暂停队列，正在运行的成员不受影响", "Queue paused manually; running members are unaffected")
          : "",
      );
      onQueueChange(updated);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("切换暂停状态失败", "Failed to toggle pause state"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleClear = async () => {
    if (busyAction) return;
    setBusyAction("clear");
    try {
      onQueueChange(await api.clearTopicQueue(topicId));
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("清空队列失败", "Failed to clear queue"));
    } finally {
      setBusyAction(null);
    }
  };

  return { handleReorder, handleTogglePause, handleClear, ...entryMutations };
}

function QueueDockRowActions({
  canRecall,
  isBusyRow,
  hasTargets,
  hasBusyTarget,
  onDispatchNow,
  onDeleteOrRecall,
}: {
  canRecall?: boolean;
  isBusyRow: boolean;
  hasTargets: boolean;
  hasBusyTarget: boolean;
  onDispatchNow: () => void;
  onDeleteOrRecall: (recall: boolean) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="qdock-row-acts">
      <button
        type="button"
        className="icon-btn qdock-icon-btn is-accent"
        disabled={isBusyRow || !hasTargets}
        onClick={onDispatchNow}
        title={
          hasBusyTarget
            ? L(
                "立刻插入当前回合（按 CLI 能力自动引导或打断顶替）",
                "Send now (steers active turn or interrupts based on CLI support)",
              )
            : L("立刻发送执行", "Send immediately")
        }
        aria-label={hasBusyTarget ? L("立刻插入", "Steer now") : L("立刻发送", "Send now")}
      >
        <Zap size={13} />
      </button>
      {canRecall && (
        <button
          type="button"
          className="icon-btn qdock-icon-btn"
          disabled={isBusyRow}
          onClick={() => onDeleteOrRecall(true)}
          title={L("撤回并放回输入框重编", "Recall to composer")}
          aria-label={L("撤回重编", "Recall to composer")}
        >
          <Undo2 size={13} />
        </button>
      )}
      <button
        type="button"
        className="icon-btn qdock-icon-btn is-danger"
        disabled={isBusyRow}
        onClick={() => onDeleteOrRecall(false)}
        title={L("从队列取消这条", "Remove from queue")}
        aria-label={L("取消排队", "Remove from queue")}
      >
        <X size={13} />
      </button>
    </div>
  );
}

interface QueueDockRowProps {
  entry: QueueEntry;
  canDrag: boolean;
  isDragging: boolean;
  isDragOver: boolean;
  isBusyRow: boolean;
  paused: boolean;
  activeSet: Set<string>;
  agentMap: Map<string, Agent>;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  onDispatchNow: () => void;
  onDeleteOrRecall: (recall: boolean) => void;
}

function QueueDockRow({
  entry,
  canDrag,
  isDragging,
  isDragOver,
  isBusyRow,
  paused,
  activeSet,
  agentMap,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  onDispatchNow,
  onDeleteOrRecall,
}: QueueDockRowProps) {
  const { L } = useI18n();
  const src = getSourceMeta(entry.sourceType);
  const rowTargets = entry.pendingTargets ?? [];
  const hasBusyTarget = rowTargets.some((aid) => activeSet.has(aid));
  const waitHint = formatQueueWaitHint(entry, paused, activeSet, agentMap, L);
  const preview = queuePreview(entry, L("(附件消息)", "(Attachment)"));

  return (
    <div
      className={`qdock-row${isDragging ? " is-dragging" : ""}${isDragOver ? " is-drag-over" : ""}`}
      draggable={canDrag}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <span
        className={`qdock-grip${!canDrag ? " is-single" : ""}`}
        title={canDrag ? L("拖动调整顺序", "Drag to reorder") : undefined}
      >
        <GripVertical size={13} />
      </span>
      {entry.priority > 0 && (
        <span className="qdock-urgent-dot" title={L("高优先", "High priority")} />
      )}
      <span className={`qdock-src ${src.cls}`}>{src.label}</span>
      <span className="qdock-text" title={preview.title}>
        {preview.text}
      </span>
      {(entry.attachments?.length ?? 0) > 0 && (
        <span
          className="qdock-att-chip"
          title={L(
            `${entry.attachments!.length} 个附件`,
            `${entry.attachments!.length} ${entry.attachments!.length === 1 ? "attachment" : "attachments"}`,
          )}
        >
          <Paperclip size={11} />
          <span>{entry.attachments!.length}</span>
        </span>
      )}
      {rowTargets.length > 0 && (
        <span className="qdock-avatars">
          {rowTargets.map((aid) => {
            const ag = agentMap.get(aid);
            return ag ? <AgentAvatar key={aid} agent={ag} size={AVATAR_SIZE.inline} /> : null;
          })}
        </span>
      )}
      <span className="qdock-wait-hint" title={waitHint}>
        {waitHint}
      </span>
      <QueueDockRowActions
        canRecall={entry.canRecall}
        isBusyRow={isBusyRow}
        hasTargets={rowTargets.length > 0}
        hasBusyTarget={hasBusyTarget}
        onDispatchNow={onDispatchNow}
        onDeleteOrRecall={onDeleteOrRecall}
      />
    </div>
  );
}

function QueueDockHeader({
  items,
  paused,
  collapsed,
  busyAction,
  uniqueTargetIds,
  agentMap,
  onToggleCollapsed,
  onTogglePause,
  onClear,
}: {
  items: QueueEntry[];
  paused: boolean;
  collapsed: boolean;
  busyAction: "pause" | "clear" | null;
  uniqueTargetIds: string[];
  agentMap: Map<string, Agent>;
  onToggleCollapsed: () => void;
  onTogglePause: () => void;
  onClear: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="qdock-head">
      <button
        type="button"
        className="qdock-head-toggle"
        onClick={onToggleCollapsed}
        aria-expanded={!collapsed}
        title={collapsed ? L("展开待发队列", "Expand queue") : L("收起待发队列", "Collapse queue")}
      >
        <span className="qdock-chev" aria-hidden="true">
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        </span>
        <strong className="qdock-title">{L(`待发队列 ${items.length}`, `Queue · ${items.length}`)}</strong>
        {uniqueTargetIds.length > 0 && (
          <span className="qdock-avatars">
            {uniqueTargetIds.slice(0, 4).map((id) => {
              const ag = agentMap.get(id);
              return ag ? <AgentAvatar key={id} agent={ag} size={AVATAR_SIZE.inline} /> : null;
            })}
          </span>
        )}
        {collapsed && items.length > 0 && (
          <span className="qdock-collapsed-preview">
            {queuePreview(items[0], L("(附件消息)", "(Attachment)")).text}
          </span>
        )}
      </button>

      <div className="qdock-head-acts">
        <button
          type="button"
          className={`qdock-act-btn${paused ? " is-amber" : ""}`}
          disabled={busyAction !== null}
          onClick={onTogglePause}
        >
          {paused ? <Play size={11.5} fill="currentColor" /> : <Pause size={11.5} />}
          <span>{paused ? L("继续执行", "Resume") : L("暂停", "Pause")}</span>
        </button>
        {items.length > 0 && (
          <button
            type="button"
            className="qdock-act-btn is-danger"
            disabled={busyAction !== null}
            onClick={onClear}
          >
            {L("清空排队", "Clear")}
          </button>
        )}
      </div>
    </div>
  );
}

function QueueDockList({
  items,
  dragId,
  dragOverId,
  busyEntryId,
  paused,
  activeSet,
  agentMap,
  setDragId,
  setDragOverId,
  onReorder,
  onDispatchNow,
  onDeleteOrRecall,
}: {
  items: QueueEntry[];
  dragId: string | null;
  dragOverId: string | null;
  busyEntryId: string | null;
  paused: boolean;
  activeSet: Set<string>;
  agentMap: Map<string, Agent>;
  setDragId: (id: string | null) => void;
  setDragOverId: (id: string | null) => void;
  onReorder: (fromId: string, toId: string) => void;
  onDispatchNow: (entry: QueueEntry) => void;
  onDeleteOrRecall: (entry: QueueEntry, recall: boolean) => void;
}) {
  return (
    <div className="qdock-list">
      {items.map((entry) => (
        <QueueDockRow
          key={entry.id}
          entry={entry}
          canDrag={items.length > 1}
          isDragging={dragId === entry.id}
          isDragOver={dragOverId === entry.id}
          isBusyRow={busyEntryId === entry.id}
          paused={paused}
          activeSet={activeSet}
          agentMap={agentMap}
          onDragStart={(e) => {
            setDragId(entry.id);
            e.dataTransfer.effectAllowed = "move";
          }}
          onDragEnd={() => {
            setDragId(null);
            setDragOverId(null);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (dragId && dragId !== entry.id) setDragOverId(entry.id);
          }}
          onDragLeave={() => {
            if (dragOverId === entry.id) setDragOverId(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverId(null);
            if (dragId && dragId !== entry.id) onReorder(dragId, entry.id);
          }}
          onDispatchNow={() => onDispatchNow(entry)}
          onDeleteOrRecall={(recall) => onDeleteOrRecall(entry, recall)}
        />
      ))}
    </div>
  );
}

export function QueueDockPanel({
  topicId,
  queue,
  agents,
  activeAgents,
  onQueueChange,
  onRecallDraft,
  onError,
}: QueueDockPanelProps) {
  const { L } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [busyEntryId, setBusyEntryId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"pause" | "clear" | null>(null);

  const items = queue?.items ?? [];
  const paused = Boolean(queue?.paused);
  const pauseReason = queue?.pauseReason ?? "";
  const prevCountRef = useRef(items.length);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const activeSet = useMemo(() => {
    const s = new Set<string>(activeAgents);
    for (const id of queue?.activeAgentIds ?? []) s.add(id);
    return s;
  }, [activeAgents, queue?.activeAgentIds]);

  useEffect(() => {
    setCollapsed(false);
    setDragId(null);
    setDragOverId(null);
    setBusyEntryId(null);
    setBusyAction(null);
    prevCountRef.current = items.length;
  }, [topicId]);

  useEffect(() => {
    if (prevCountRef.current === 0 && items.length > 0) setCollapsed(false);
    prevCountRef.current = items.length;
  }, [items.length]);

  const actions = useQueueDockActions({
    topicId, queue, items, paused, onQueueChange, onRecallDraft, onError,
    busyAction, setBusyAction, setBusyEntryId,
  });

  if (items.length === 0 && !paused) return null;

  const uniqueTargetIds = Array.from(new Set(items.flatMap((it) => it.pendingTargets ?? [])));

  return (
    <div
      className={`qdock-tray${paused ? " is-paused" : ""}`}
      role="region"
      aria-label={L("待发队列", "Send queue")}
    >
      <QueueDockHeader
        items={items}
        paused={paused}
        collapsed={collapsed}
        busyAction={busyAction}
        uniqueTargetIds={uniqueTargetIds}
        agentMap={agentMap}
        onToggleCollapsed={() => setCollapsed((v) => !v)}
        onTogglePause={() => void actions.handleTogglePause()}
        onClear={() => void actions.handleClear()}
      />

      {paused && (
        <div className="qdock-pause-banner">
          <span>
            {pauseReason || L("排队已暂停，正在运行的成员不受影响", "Queue paused; running members are unaffected")}
          </span>
        </div>
      )}

      {!collapsed && items.length > 0 && (
        <QueueDockList
          items={items}
          dragId={dragId}
          dragOverId={dragOverId}
          busyEntryId={busyEntryId}
          paused={paused}
          activeSet={activeSet}
          agentMap={agentMap}
          setDragId={setDragId}
          setDragOverId={setDragOverId}
          onReorder={(fromId, toId) => void actions.handleReorder(fromId, toId)}
          onDispatchNow={(entry) => void actions.handleDispatchNow(entry)}
          onDeleteOrRecall={(entry, recall) => void actions.handleDeleteOrRecall(entry, recall)}
        />
      )}
    </div>
  );
}
