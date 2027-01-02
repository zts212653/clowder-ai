import type { Project, Topic } from "../../lib/api";
import { canDragUnitInZone } from "../../lib/sidebarView";
import type { SidebarTopUnit } from "../../lib/topicTree";
import {
  SidebarTopicRow,
  type PinnedOriginMeta,
  type SidebarIndentLevel,
  type SidebarRowContext,
  type UnitDragMeta,
} from "./SidebarTopicRows";
import "./SidebarTree.css";

interface SidebarUnitsSharedProps {
  groupId: string;
  project?: Project;
  sourceGroup?: string;
  allowCrossGroup?: boolean;
  disableDrag?: boolean;
  urgentStyle?: boolean;
  indentLevel?: SidebarIndentLevel;
  pinnedOriginFor?: (topic: Topic) => PinnedOriginMeta | undefined;
  ctx: SidebarRowContext;
}

function buildUnitDragMeta({
  unit,
  zoneUnits,
  zoneIdx,
  groupId,
  project,
  sourceGroup,
  allowCrossGroup = false,
  disableDrag = false,
  ctx,
}: SidebarUnitsSharedProps & {
  unit: SidebarTopUnit;
  zoneUnits: SidebarTopUnit[];
  zoneIdx: number;
}): UnitDragMeta | undefined {
  if (disableDrag) return undefined;
  const zoneId = sourceGroup
    ? `unit:${groupId}:g:${sourceGroup}`
    : `unit:${groupId}:${unit.pinned ? "pin" : "unpin"}`;
  const canReorderInZone =
    canDragUnitInZone(unit.pinned, ctx.viewPrefs, ctx.dragGuard) &&
    Boolean(ctx.onReorderTopics);
  const unitAllowCrossGroup = Boolean(
    allowCrossGroup && project && !unit.pinned && ctx.onMoveTopicToGroup,
  );
  const showBlockedPrompt =
    !canReorderInZone &&
    !unit.pinned &&
    zoneUnits.length > 1 &&
    Boolean(ctx.onNotifyManualSortNeeded) &&
    !ctx.dragGuard.filterActive &&
    !ctx.dragGuard.archivedOnly &&
    !ctx.dragGuard.query.trim();
  const needsDragMeta =
    zoneIdx >= 0 &&
    ((canReorderInZone && zoneUnits.length > 1) || unitAllowCrossGroup || showBlockedPrompt);
  if (!needsDragMeta) return undefined;
  return {
    zoneId,
    key: sourceGroup ? `${groupId}::g:${sourceGroup}::${unit.key}` : `${groupId}::${unit.key}`,
    index: zoneIdx,
    zoneUnits,
    pinnedZone: unit.pinned,
    projectId: unitAllowCrossGroup ? project!.id : undefined,
    sourceGroup: unitAllowCrossGroup ? (sourceGroup ?? "") : undefined,
    canReorderInZone,
    allowCrossGroup: unitAllowCrossGroup,
    onCrossGroupDrop:
      unitAllowCrossGroup && project
        ? (targetGroup, topic) => ctx.onMoveTopicToGroup?.(project, topic, targetGroup)
        : undefined,
    onReorderBlocked: !canReorderInZone ? ctx.onNotifyManualSortNeeded : undefined,
  };
}

function SidebarUnitItem(
  props: SidebarUnitsSharedProps & {
    unit: SidebarTopUnit;
    zoneUnits: SidebarTopUnit[];
    zoneIdx: number;
    hasTreeBranches: boolean;
  },
) {
  const {
    unit,
    groupId,
    urgentStyle = false,
    hasTreeBranches,
    indentLevel = 0,
    pinnedOriginFor,
    ctx,
  } = props;
  const unitDrag = buildUnitDragMeta(props);

  if (unit.kind === "topic" && unit.topic) {
    return (
      <SidebarTopicRow
        topic={unit.topic}
        hasTreeBranches={hasTreeBranches}
        indentLevel={indentLevel}
        urgentStyle={urgentStyle}
        unitDrag={unitDrag}
        pinnedOrigin={pinnedOriginFor?.(unit.topic)}
        ctx={ctx}
      />
    );
  }

  const renderedRows = unit.rows.map((row) => (
    <SidebarTopicRow
      key={`${groupId}:${row.key}`}
      topic={row.topic}
      treeRow={row}
      hasTreeBranches={hasTreeBranches}
      indentLevel={indentLevel}
      urgentStyle={false}
      unitDrag={row.depth === 0 ? unitDrag : undefined}
      pinnedOrigin={row.depth === 0 ? pinnedOriginFor?.(row.topic) : undefined}
      ctx={ctx}
    />
  ));

  if (unitDrag) {
    const dragCur = ctx.dragStateRef.current;
    const inActiveZone = ctx.draggingZone === unitDrag.zoneId && dragCur !== null;
    const isUnitDragging = inActiveZone && ctx.draggingKey === unitDrag.key;
    const showUnitDropBefore =
      inActiveZone &&
      ctx.dropSlot !== null &&
      ctx.dropSlot <= dragCur.groupEnd &&
      ctx.dropSlot === unitDrag.index;
    const showUnitDropAfter =
      inActiveZone &&
      ctx.dropSlot !== null &&
      ctx.dropSlot === dragCur.groupEnd + 1 &&
      unitDrag.index === dragCur.groupEnd;
    return (
      <div
        data-drag-zone={unitDrag.zoneId}
        className={`sb-drag-unit${isUnitDragging ? " is-dragging" : ""}${showUnitDropBefore ? " is-drop-before" : ""}${showUnitDropAfter ? " is-drop-after" : ""}`}
      >
        {renderedRows}
      </div>
    );
  }

  return <>{renderedRows}</>;
}

export function SidebarUnitsList(
  props: SidebarUnitsSharedProps & {
    units: SidebarTopUnit[];
    hasTreeBranches: boolean;
  },
) {
  const { units, hasTreeBranches, groupId } = props;
  const pinnedZone = units.filter((u) => u.pinned);
  const unpinnedZone = units.filter((u) => !u.pinned);
  const pinnedIdxMap = new Map(pinnedZone.map((u, i) => [u.key, i]));
  const unpinnedIdxMap = new Map(unpinnedZone.map((u, i) => [u.key, i]));

  return (
    <div className={hasTreeBranches ? "sb-tag-tree" : "sb-unit-list"}>
      {units.map((unit) => {
        const zoneUnits = unit.pinned ? pinnedZone : unpinnedZone;
        const zoneIdx = (unit.pinned ? pinnedIdxMap : unpinnedIdxMap).get(unit.key) ?? -1;
        const itemKey =
          unit.kind === "topic" && unit.topic ? unit.topic.id : `${groupId}:${unit.key}`;
        return (
          <SidebarUnitItem
            key={itemKey}
            {...props}
            unit={unit}
            zoneUnits={zoneUnits}
            zoneIdx={zoneIdx}
          />
        );
      })}
    </div>
  );
}
