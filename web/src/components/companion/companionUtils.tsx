import { Check } from "lucide-react";
import type { Agent, CompanionMemory, CompanionOpenLoop, Locale } from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";

export const ALL_TOKEN = "*";

export type LoopPresetKey = "soon" | "tomorrow" | "in3days" | "weekend";

export interface LoopDueOption {
  key: LoopPresetKey;
  label: string;
  dueISO: string;
}

export function buildLoopDueOptions(now: Date, locale: Locale): LoopDueOption[] {
  const y = now.getFullYear();
  const mo = now.getMonth();
  const d = now.getDate();
  const options: LoopDueOption[] = [];

  // Option 1: today afternoon (15:00) only while 15:00 is still in the future;
  // otherwise "+2h" only if it stays on the same calendar day (never silently spills to 01:00 tomorrow).
  const todayAfternoon = new Date(y, mo, d, 15, 0, 0, 0);
  if (todayAfternoon.getTime() > now.getTime()) {
    options.push({
      key: "soon",
      label: tr("今天下午", "Today 15:00", locale),
      dueISO: todayAfternoon.toISOString(),
    });
  } else {
    const plus2h = new Date(now.getTime() + 2 * 3600 * 1000);
    if (plus2h.getDate() === d) {
      const hh = String(plus2h.getHours()).padStart(2, "0");
      const mm = String(plus2h.getMinutes()).padStart(2, "0");
      options.push({
        key: "soon",
        label: tr("2 小时后", `Today ${hh}:${mm}`, locale),
        dueISO: plus2h.toISOString(),
      });
    }
  }

  options.push({
    key: "tomorrow",
    label: tr("明天上午", "Tomorrow 09:30", locale),
    dueISO: new Date(y, mo, d + 1, 9, 30, 0, 0).toISOString(),
  });

  options.push({
    key: "in3days",
    label: tr("3 天后", "In 3 days", locale),
    dueISO: new Date(y, mo, d + 3, 10, 0, 0, 0).toISOString(),
  });

  const wd = now.getDay(); // 0=Sun, 6=Sat
  if (wd === 6) {
    const satMorning = new Date(y, mo, d, 10, 0, 0, 0);
    if (satMorning.getTime() > now.getTime()) {
      options.push({
        key: "weekend",
        label: tr("今天上午", "Today 10:00", locale),
        dueISO: satMorning.toISOString(),
      });
    } else {
      options.push({
        key: "weekend",
        label: tr("明天周日", "Sun 10:00", locale),
        dueISO: new Date(y, mo, d + 1, 10, 0, 0, 0).toISOString(),
      });
    }
  } else if (wd === 0) {
    options.push({
      key: "weekend",
      label: tr("下周六", "Next Sat", locale),
      dueISO: new Date(y, mo, d + 6, 10, 0, 0, 0).toISOString(),
    });
  } else {
    const delta = 6 - wd;
    options.push({
      key: "weekend",
      label: tr("本周六", "This Sat", locale),
      dueISO: new Date(y, mo, d + delta, 10, 0, 0, 0).toISOString(),
    });
  }
  return options;
}

export function formatLoopDueLabel(lp: CompanionOpenLoop, locale: Locale): string {
  if (lp.dueAt) {
    const dt = new Date(lp.dueAt);
    if (Number.isFinite(dt.getTime())) {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const startOfTarget = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
      const dayDiff = Math.round((startOfTarget - startOfToday) / 86400000);
      const hh = String(dt.getHours()).padStart(2, "0");
      const mm = String(dt.getMinutes()).padStart(2, "0");
      const hm = `${hh}:${mm}`;
      if (dayDiff === 0) return tr(`今天 ${hm}`, `Today ${hm}`, locale);
      if (dayDiff === 1) return tr(`明天 ${hm}`, `Tomorrow ${hm}`, locale);
      if (dayDiff === 2) return tr(`后天 ${hm}`, `In 2 days ${hm}`, locale);
      const mon = String(dt.getMonth() + 1).padStart(2, "0");
      const day = String(dt.getDate()).padStart(2, "0");
      return `${mon}-${day} ${hm}`;
    }
  }
  return lp.whenLabel || "";
}

export function getMemoryMaxCharsPresets(locale: Locale) {
  return [
    { value: 100, label: tr("100 字", "100 chars", locale), sub: tr("精简", "Brief", locale) },
    { value: 150, label: tr("150 字", "150 chars", locale), sub: tr("标准", "Standard", locale) },
    { value: 300, label: tr("300 字", "300 chars", locale), sub: tr("详尽", "Detailed", locale) },
    { value: 600, label: tr("600 字", "600 chars", locale), sub: tr("长文", "Long", locale) },
  ];
}

export function formatRelativeTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return tr("尚未整理", "Not organized yet", locale);
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return tr("尚未整理", "Not organized yet", locale);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now", locale);
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return tr(`${mins} 分钟前`, `${mins}m ago`, locale);
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return tr(`${hrs} 小时前`, `${hrs}h ago`, locale);
  }
  const days = Math.floor(diffSec / 86400);
  return tr(`${days} 天前`, `${days}d ago`, locale);
}

export function resolveVisibleIds(mem: CompanionMemory, agents: Agent[]): string[] {
  if (mem.visibleAgents.includes(ALL_TOKEN)) {
    return agents.map((a) => a.id);
  }
  const known = new Set(agents.map((a) => a.id));
  return mem.visibleAgents.filter((id) => known.has(id));
}

export function memoryVisibleTo(mem: CompanionMemory, agentId: string): boolean {
  return mem.visibleAgents.includes(ALL_TOKEN) || mem.visibleAgents.includes(agentId);
}

export function CompanionAvatarPicker({
  agents,
  selectedIds,
  onToggle,
}: {
  agents: Agent[];
  selectedIds: string[];
  onToggle: (agentId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="comp-ava-picker">
      {agents.map((ag) => {
        const on = selectedIds.includes(ag.id);
        return (
          <button
            key={ag.id}
            type="button"
            className={`comp-ava-toggle${on ? "" : " is-off"}`}
            title={
              on
                ? L(`${ag.displayName}（可见，点击取消）`, `${ag.displayName} (Visible, click to hide)`)
                : L(`${ag.displayName}（不可见，点击开放）`, `${ag.displayName} (Hidden, click to share)`)
            }
            aria-label={
              on
                ? L(`${ag.displayName}可见`, `Visible to ${ag.displayName}`)
                : L(`${ag.displayName}不可见`, `Hidden from ${ag.displayName}`)
            }
            aria-pressed={on}
            onClick={() => onToggle(ag.id)}
          >
            <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
            {on && (
              <span className="comp-ava-check" aria-hidden="true">
                <Check size={9} strokeWidth={3} />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
