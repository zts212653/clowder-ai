import { useMemo, useState } from "react";
import { Pin, X } from "lucide-react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  buildBatchTopicSections,
  selectedGroupTopics,
  type BatchTopicSection,
} from "../../lib/sidebarView";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { Checkbox } from "../../ui/Checkbox";

export type BatchState = { project: Project; target?: string; ids: string[] };

function BatchSectionRows({
  sec,
  target,
  selectedIdSet,
  onToggleSection,
  onToggleTopic,
}: {
  sec: BatchTopicSection;
  target?: string;
  selectedIdSet: Set<string>;
  onToggleSection: (secTopics: Topic[], allSecSelected: boolean) => void;
  onToggleTopic: (id: string, checked: boolean) => void;
}) {
  const { L } = useI18n();
  const isSelectable = (t: Topic) => !target || t.groupName !== target;
  const selectable = sec.topics.filter(isSelectable);
  const allSecSelected =
    selectable.length > 0 && selectable.every((t) => selectedIdSet.has(t.id));

  return (
    <div className="tg-batch-sec">
      <div className="tg-batch-sec-head">
        <span className="tg-batch-sec-title">{sec.label}</span>
        <span className="sb-count">{sec.topics.length}</span>
        {selectable.length > 0 && (
          <button
            type="button"
            className="tg-batch-sec-all"
            onClick={() => onToggleSection(sec.topics, allSecSelected)}
          >
            {allSecSelected ? L("取消", "Clear") : L("全选", "All")}
          </button>
        )}
      </div>
      {sec.topics.map((t) => {
        const inTarget = Boolean(target && t.groupName === target);
        return (
          <label key={t.id} className={inTarget ? "is-disabled" : undefined}>
            <Checkbox
              disabled={inTarget}
              checked={!inTarget && selectedIdSet.has(t.id)}
              onChange={(checked) => onToggleTopic(t.id, checked)}
            />
            <span className="tg-batch-row-title">{getTopicDisplayTitle(t.title, L)}</span>
            {inTarget && (
              <em className="tg-batch-row-tag">{L("已在组内", "In group")}</em>
            )}
            {t.pinned && !t.archived && (
              <Pin
                size={11}
                fill="currentColor"
                className="topic-row-pin"
                aria-label={L("已置顶", "Pinned")}
              />
            )}
          </label>
        );
      })}
    </div>
  );
}

function BatchActionBar({
  target,
  selected,
  visibleSelectable,
  allVisible,
  busy,
  error,
  hasPanel,
  onToggleAllVisible,
  onClose,
  onPrimary,
  onRemove,
}: {
  target?: string;
  selected: Topic[];
  visibleSelectable: Topic[];
  allVisible: boolean;
  busy: boolean;
  error: string;
  hasPanel: boolean;
  onToggleAllVisible: () => void;
  onClose: () => void;
  onPrimary: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onRemove: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="tg-bar">
      {!hasPanel && error && <small role="alert">{error}</small>}
      <div>
        <strong>{L(`已选 ${selected.length} 项`, `${selected.length} selected`)}</strong>
        <button type="button" disabled={visibleSelectable.length === 0} onClick={onToggleAllVisible}>
          {allVisible ? L("清空", "Clear") : L("全选", "All")}
        </button>
        <button type="button" onClick={onClose}>
          {L("取消", "Cancel")}
        </button>
      </div>
      <div>
        <button type="button" disabled={!selected.length || busy} onClick={onPrimary}>
          {target ? `${L("确认移入", "Move")} (${selected.length})` : L("移动到分组…", "Move to…")}
        </button>
        {!target && (
          <button type="button" disabled={busy || !selected.some((t) => t.groupName)} onClick={onRemove}>
            {L("移出", "Remove")}
          </button>
        )}
      </div>
    </div>
  );
}

export function TopicGroupBatchList({
  batch,
  project,
  rows,
  pool,
  busy,
  error,
  hasPanel,
  onChangeIds,
  onMove,
  onOpenMove,
  onClose,
}: {
  batch: BatchState;
  project: Project;
  rows: Topic[];
  pool: Topic[];
  busy: boolean;
  error: string;
  hasPanel: boolean;
  onChangeIds: (ids: string[]) => void;
  onMove: (project: Project, topics: Topic[], name: string) => void;
  onOpenMove: (project: Project, topics: Topic[], x: number, y: number) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const [onlyUngrouped, setOnlyUngrouped] = useState(false);

  const selectedIdSet = useMemo(() => new Set(batch.ids), [batch.ids]);
  const groupOrder = project.topicGroups ?? [];
  const { sections, hasMixed } = useMemo(
    () => buildBatchTopicSections(rows, groupOrder, L("未分组", "Ungrouped")),
    [rows, groupOrder, L],
  );
  const visibleSections = onlyUngrouped ? sections.filter((s) => s.isUngrouped) : sections;
  const isSelectable = (t: Topic) => !batch.target || t.groupName !== batch.target;
  const visibleSelectable = visibleSections.flatMap((s) => s.topics.filter(isSelectable));
  const allVisible =
    visibleSelectable.length > 0 && visibleSelectable.every((t) => selectedIdSet.has(t.id));
  const selected = useMemo(
    () => selectedGroupTopics(pool, project.id, selectedIdSet, batch.target),
    [pool, project.id, selectedIdSet, batch.target],
  );

  const toggleSection = (secTopics: Topic[], allSecSelected: boolean) => {
    const selectableIds = secTopics.filter(isSelectable).map((t) => t.id);
    if (selectableIds.length === 0) return;
    if (allSecSelected) {
      const remove = new Set(selectableIds);
      onChangeIds(batch.ids.filter((id) => !remove.has(id)));
    } else {
      onChangeIds([...new Set([...batch.ids, ...selectableIds])]);
    }
  };

  return (
    <>
      <div className="tg-tip">
        <span>
          {batch.target
            ? L(`移入「${batch.target}」· 勾选下方会话`, `Move to ${batch.target}`)
            : project.name}
        </span>
        <button type="button" onClick={onClose} aria-label={L("关闭整理模式", "Close organize mode")}>
          <X size={14} />
        </button>
      </div>
      {(hasMixed || onlyUngrouped) && (
        <div className="tg-batch-filter" role="tablist" aria-label={L("筛选会话", "Filter topics")}>
          <button
            type="button"
            role="tab"
            aria-selected={!onlyUngrouped}
            className={!onlyUngrouped ? "is-active" : undefined}
            onClick={() => setOnlyUngrouped(false)}
          >
            {L("全部", "All")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={onlyUngrouped}
            className={onlyUngrouped ? "is-active" : undefined}
            onClick={() => setOnlyUngrouped(true)}
          >
            {L("仅未分组", "Ungrouped")}
          </button>
        </div>
      )}
      <div className="topic-list tg-rows">
        {visibleSections.map((sec) => (
          <BatchSectionRows
            key={sec.key || "__ungrouped__"}
            sec={sec}
            target={batch.target}
            selectedIdSet={selectedIdSet}
            onToggleSection={toggleSection}
            onToggleTopic={(id, checked) =>
              onChangeIds(
                checked ? [...batch.ids, id] : batch.ids.filter((x) => x !== id),
              )
            }
          />
        ))}
        {visibleSections.length === 0 &&
          (onlyUngrouped && rows.length > 0 ? (
            <div className="tg-batch-empty">
              <span>{L("当前会话均已分组", "All topics are grouped")}</span>
              <button
                type="button"
                className="tg-all-pinned-link"
                onClick={() => setOnlyUngrouped(false)}
              >
                {L("查看全部会话", "View all topics")}
              </button>
            </div>
          ) : (
            <div className="tg-batch-empty">
              {L("当前没有可选会话", "No topics available")}
            </div>
          ))}
      </div>
      <BatchActionBar
        target={batch.target}
        selected={selected}
        visibleSelectable={visibleSelectable}
        allVisible={allVisible}
        busy={busy}
        error={error}
        hasPanel={hasPanel}
        onToggleAllVisible={() => {
          const visIds = new Set(visibleSelectable.map((t) => t.id));
          onChangeIds(
            allVisible
              ? batch.ids.filter((id) => !visIds.has(id))
              : [...new Set([...batch.ids, ...visIds])],
          );
        }}
        onClose={onClose}
        onPrimary={(e) =>
          batch.target
            ? onMove(project, selected, batch.target)
            : onOpenMove(project, selected, e.clientX, e.clientY)
        }
        onRemove={() => onMove(project, selected, "")}
      />
    </>
  );
}
