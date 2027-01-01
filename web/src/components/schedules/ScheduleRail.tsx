import { useRef, type CSSProperties } from "react";
import { BellOff } from "lucide-react";
import type { Agent, Schedule } from "../../lib/api";
import { openContextMenuFromEvent, type ContextMenuEntry } from "../../lib/contextMenu";
import { useI18n } from "../../lib/i18n";
import { SCHED_RAIL_WIDTH_SPEC } from "../../lib/paneWidth";
import { writeTextToClipboard } from "../../lib/messageCopy";
import { toast } from "../../lib/toast";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { PaneResizer, useObservedParentWidth, usePersistedPaneWidth } from "../../ui/PaneResizer";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatCountdown, humanizeCron, statusDotClass, type DraftState } from "./scheduleUtils";

export interface ScheduleRailProps {
  draft: DraftState | null;
  schedules: Schedule[];
  selectedId: string;
  agentMap: Map<string, Agent>;
  onSelect: (s: Schedule) => void;
  onRunScheduleNow?: (s: Schedule) => void;
  onToggleScheduleEnabled?: (s: Schedule) => void;
  onJumpToTopic?: (topicId: string) => void;
}

export function ScheduleRail({
  draft,
  schedules,
  selectedId,
  agentMap,
  onSelect,
  onRunScheduleNow,
  onToggleScheduleEnabled,
  onJumpToTopic,
}: ScheduleRailProps) {
  const { L, resolvedLocale } = useI18n();
  const railRef = useRef<HTMLElement>(null);
  const parentWidth = useObservedParentWidth(railRef);
  const rail = usePersistedPaneWidth(
    SCHED_RAIL_WIDTH_SPEC,
    parentWidth > 0 ? Math.floor(parentWidth * 0.45) : undefined,
  );

  return (
    <aside ref={railRef} className="sched-rail" style={{ "--pane-w": `${rail.width}px` } as CSSProperties}>
      <PaneResizer
        side="left"
        variant="edge"
        {...rail.resizerProps}
        label={L("调整定时任务列表宽度", "Resize schedules list")}
      />
      <div className="sched-rail-list">
        {draft?.isNew && (
          <div className="sched-rail-item is-selected">
            <div className="sched-rail-top">
              <span className="sched-dot is-enabled" />
              <span className="sched-rail-name">
                {draft.name.trim() || L("未命名定时任务", "Untitled Schedule")}
              </span>
            </div>
            <div className="sched-rail-meta">
              <span>
                {humanizeCron(draft.cronExpr, resolvedLocale)}
                {L(" · 草稿", " · Draft")}
              </span>
            </div>
          </div>
        )}
        {schedules.map((s) => {
          const selected = !draft?.isNew && s.id === selectedId;
          const countdown = s.enabled
            ? formatCountdown(s.nextRunAt, resolvedLocale)
            : L("已暂停", "Paused");
          return (
            <div
              key={s.id}
              className={`sched-rail-item${selected ? " is-selected" : ""}${!s.enabled ? " is-paused" : ""}`}
              onClick={() => onSelect(s)}
              onContextMenu={(e) => {
                const items: ContextMenuEntry[] = [];
                if (onRunScheduleNow) {
                  items.push({
                    kind: "item",
                    id: "sched-run",
                    label: L("立即跑一次", "Run now"),
                    icon: "play",
                    disabled: s.lastStatus === "running",
                    onSelect: () => onRunScheduleNow(s),
                  });
                }
                if (onToggleScheduleEnabled) {
                  items.push({
                    kind: "item",
                    id: "sched-toggle",
                    label: s.enabled ? L("暂停任务", "Pause schedule") : L("启用任务", "Enable schedule"),
                    icon: s.enabled ? "pause" : "play",
                    onSelect: () => onToggleScheduleEnabled(s),
                  });
                }
                if (s.topicMode === "reuse" && s.topicId && onJumpToTopic) {
                  const tid = s.topicId;
                  items.push({
                    kind: "item",
                    id: "sched-topic",
                    label: L("打开绑定话题", "Open bound topic"),
                    icon: "message",
                    onSelect: () => onJumpToTopic(tid),
                  });
                }
                items.push({ kind: "separator" });
                items.push({
                  kind: "item",
                  id: "sched-copy-name",
                  label: L("复制任务名称", "Copy name"),
                  icon: "copy",
                  onSelect: async () => {
                    const ok = await writeTextToClipboard(s.name);
                    if (ok) toast.success(L("已复制任务名称", "Schedule name copied"));
                    else toast.error(L("复制失败", "Copy failed"));
                  },
                });
                openContextMenuFromEvent(e, items, {
                  ariaLabel: L("定时任务菜单", "Schedule actions"),
                });
              }}
            >
              <div className="sched-rail-top">
                {s.lastStatus === "running" ? (
                  <WorkingIndicator dotSlot size={12} />
                ) : (
                  <span className={statusDotClass(s)} />
                )}
                <span className="sched-rail-name">{s.name}</span>
                {s.silent && (
                  <span className="sched-rail-silent" title={L("静默完工（出错或 @你 仍提醒）", "Silent on completion (errors & pings still alert)")}>
                    <BellOff size={11} aria-hidden="true" />
                  </span>
                )}
              </div>
              <div className="sched-rail-meta">
                <span>
                  {humanizeCron(s.cronExpr, resolvedLocale)}
                  {countdown ? ` · ${countdown}` : ""}
                </span>
                <span className="sched-rail-avatars">
                  {s.agentIds.map((aid) => {
                    const ag = agentMap.get(aid);
                    return ag ? <AgentAvatar key={aid} agent={ag} size={AVATAR_SIZE.compact} /> : null;
                  })}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
