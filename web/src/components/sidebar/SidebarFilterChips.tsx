import { Archive, Bell, BellOff, Folder, Inbox, Pin, X } from "lucide-react";
import type { Agent } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  NO_PROJECT_FILTER,
  type TopicFilterState,
  type TopicStatusFilter,
} from "../../lib/topicFilter";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SearchField } from "../../ui/SearchField";
import "./SidebarFilterChips.css";

const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

export function SidebarSearchStrip({
  query,
  onQueryChange,
  onOpenSearch,
  notificationsMuted,
  onToggleMute,
}: {
  query: string;
  onQueryChange: (next: string) => void;
  onOpenSearch: (initialQuery?: string) => void;
  notificationsMuted: boolean;
  onToggleMute?: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="sb-search-strip">
      <SearchField
        variant="subtle"
        size="md"
        fullWidth
        value={query}
        onChange={onQueryChange}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter" && query.trim()) {
            e.preventDefault();
            onOpenSearch(query.trim());
          }
        }}
        placeholder={L("查找话题...", "Search topics...")}
        ariaLabel={L("查找话题", "Search topics")}
        trailing={
          <button
            type="button"
            className="sb-search-kbd"
            title={L(
              `全局搜索消息（${isMacPlatform ? "⌘K" : "Ctrl+K"}）`,
              `Global message search (${isMacPlatform ? "⌘K" : "Ctrl+K"})`,
            )}
            onClick={() => onOpenSearch(query.trim())}
          >
            {isMacPlatform ? "⌘K" : "Ctrl+K"}
          </button>
        }
      />
      {onToggleMute && (
        <button
          type="button"
          className={`icon-btn sb-mute-btn${notificationsMuted ? " is-muted" : ""}`}
          title={
            notificationsMuted
              ? L("提醒已静音 · 点击恢复桌面通知与提示音", "Notifications muted · click to unmute")
              : L("临时静音（暂停桌面通知与提示音）", "Mute temporarily (pause desktop alerts & sounds)")
          }
          aria-label={notificationsMuted ? L("恢复提醒", "Unmute alerts") : L("临时静音", "Mute alerts")}
          aria-pressed={notificationsMuted}
          onClick={onToggleMute}
        >
          {notificationsMuted ? <BellOff size={15} /> : <Bell size={15} />}
        </button>
      )}
    </div>
  );
}

function getStatusChipMeta(
  status: Exclude<TopicStatusFilter, "">,
  L: <T>(zh: T, en: T) => T,
): { label: string; dot?: string; icon?: "pin" | "archive" } {
  switch (status) {
    case "working":
      return { label: L("干活中", "Working"), dot: "var(--blue)" };
    case "unread":
      return { label: L("未读", "Unread"), dot: "var(--blue)" };
    case "needs_reply":
      return { label: L("待我回复", "Needs reply"), dot: "var(--amber)" };
    case "pinned":
      return { label: L("已置顶", "Pinned"), icon: "pin" };
    case "archived":
      return { label: L("已归档", "Archived"), icon: "archive" };
  }
}

export function SidebarFilterChips({
  filter,
  projectNameById,
  agentById,
  onToggleStatus,
  onToggleProject,
  onToggleAgent,
  onResetFilters,
}: {
  filter: TopicFilterState;
  projectNameById: Map<string, string>;
  agentById: Map<string, Agent>;
  onToggleStatus: (next: Exclude<TopicStatusFilter, "">) => void;
  onToggleProject: (projectId: string) => void;
  onToggleAgent: (agentId: string) => void;
  onResetFilters: () => void;
}) {
  const { L } = useI18n();

  return (
    <div className="sb-active-chips">
      {filter.status &&
        (() => {
          const m = getStatusChipMeta(filter.status, L);
          return (
            <button
              type="button"
              className="sb-filter-chip"
              title={L("移除状态筛选", "Remove status filter")}
              onClick={() => onToggleStatus(filter.status as Exclude<TopicStatusFilter, "">)}
            >
              {m.dot && <span className="dot sb-chip-dot" style={{ background: m.dot }} />}
              {m.icon === "pin" && <Pin size={10} />}
              {m.icon === "archive" && <Archive size={10} />}
              <span className="sb-filter-chip-txt">{m.label}</span>
              <span className="sb-filter-chip-x">
                <X size={10} />
              </span>
            </button>
          );
        })()}

      {filter.projectIds.map((pid) => {
        const label =
          pid === NO_PROJECT_FILTER
            ? L("自由话题", "Free Topics")
            : projectNameById.get(pid) ?? pid;
        return (
          <button
            key={pid}
            type="button"
            className="sb-filter-chip"
            title={L("移除项目筛选", "Remove project filter")}
            onClick={() => onToggleProject(pid)}
          >
            {pid === NO_PROJECT_FILTER ? <Inbox size={11} /> : <Folder size={11} />}
            <span className="sb-filter-chip-txt">{label}</span>
            <span className="sb-filter-chip-x">
              <X size={10} />
            </span>
          </button>
        );
      })}

      {filter.agentIds.map((aid) => {
        const ag = agentById.get(aid);
        const label = ag?.displayName || ag?.name || aid;
        return (
          <button
            key={aid}
            type="button"
            className="sb-filter-chip"
            title={L("移除成员筛选", "Remove member filter")}
            onClick={() => onToggleAgent(aid)}
          >
            <AgentAvatar agent={ag} size={AVATAR_SIZE.chip} />
            <span className="sb-filter-chip-txt">{label}</span>
            <span className="sb-filter-chip-x">
              <X size={10} />
            </span>
          </button>
        );
      })}

      <button type="button" className="sb-chips-clear" onClick={onResetFilters}>
        {L("清除", "Clear")}
      </button>
    </div>
  );
}
