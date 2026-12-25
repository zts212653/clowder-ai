import {
  BarChart3,
  BookMarked,
  Clock,
  Database,
  Layers,
  MessageSquare,
  Puzzle,
  Settings,
  Users,
} from "lucide-react";
import { usePluginSlots, type ActivePluginSlot } from "../ui/PluginViewFrame";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import { useI18n } from "../lib/i18n";
import {
  buildFriendsNavTitle,
  buildSchedulesNavTitle,
  shouldShowDataNav,
  shouldShowFriendsNavDot,
  shouldShowSchedulesErrorDot,
} from "../lib/navRail";
import "./NavRail.css";

interface NavRailProps {
  chatActive: boolean;
  chatUnreadCount?: number;
  worksActive: boolean;
  worksCount?: number;
  libraryActive: boolean;
  libraryCount?: number;
  usageActive: boolean;
  dataActive: boolean;
  dataCount?: number;
  dataLivePulse?: boolean;
  schedulesActive: boolean;
  schedulesCount?: number;
  schedulesRunning?: boolean;
  schedulesErrorCount?: number;
  friendsActive?: boolean;
  friendsCount?: number;
  friendsOnlineCount?: number;
  friendsPendingCount?: number;
  activePluginKey?: string | null;
  settingsOpen?: boolean;
  cliUpdatableCount?: number;
  onOpenChat: () => void;
  onOpenWorks: () => void;
  onOpenLibrary: () => void;
  onOpenUsage: () => void;
  onOpenData: () => void;
  onOpenSchedules: () => void;
  onOpenFriends?: () => void;
  onOpenPluginSlot?: (slot: ActivePluginSlot) => void;
  onOpenSettings: () => void;
}

function buildNavRailTitles(props: NavRailProps, isEn: boolean) {
  const {
    chatActive,
    chatUnreadCount = 0,
    worksCount = 0,
    libraryCount = 0,
    dataCount = 0,
    dataLivePulse = false,
    schedulesCount = 0,
    schedulesRunning = false,
    schedulesErrorCount = 0,
    friendsCount = 0,
    friendsOnlineCount = 0,
    friendsPendingCount = 0,
    cliUpdatableCount = 0,
  } = props;

  return {
    chatTitle: isEn
      ? !chatActive && chatUnreadCount > 0
        ? `Chat & Topics (${chatUnreadCount} unread)`
        : "Chat & Topics"
      : !chatActive && chatUnreadCount > 0
        ? `对话与话题（${chatUnreadCount} 条未读）`
        : "对话与话题",
    worksTitle: isEn
      ? worksCount > 0
        ? `Works · ${worksCount}`
        : "Works Gallery"
      : worksCount > 0
        ? `作品 · ${worksCount}`
        : "全局作品库",
    libraryTitle: isEn
      ? libraryCount > 0
        ? `Library · ${libraryCount} (Instructions · Skills · MCP)`
        : "Library (Instructions · Skills · MCP)"
      : libraryCount > 0
        ? `资源库 · ${libraryCount}（指令集 · Skills · MCP）`
        : "资源库（指令集 · Skills · MCP）",
    dataTitle: isEn
      ? dataCount > 0
        ? `Shared DB · ${dataCount} tables${dataLivePulse ? " (updated)" : ""}`
        : "Shared SQLite Workspace (Read-only)"
      : dataCount > 0
        ? `共享数据 · ${dataCount} 张表${dataLivePulse ? "（刚有写入）" : ""}`
        : "猫猫共享 SQLite 数据（只读）",
    schedulesTitle: buildSchedulesNavTitle(
      { schedulesCount, schedulesRunning, schedulesErrorCount },
      isEn,
    ),
    friendsTitle: buildFriendsNavTitle(
      { friendsCount, friendsOnlineCount, friendsPendingCount },
      isEn,
    ),
    settingsTitle: isEn
      ? cliUpdatableCount > 0
        ? `Settings (${cliUpdatableCount} CLI updates available)`
        : "Settings"
      : cliUpdatableCount > 0
        ? `设置（${cliUpdatableCount} 个 CLI 有新版本）`
        : "设置（通用 · 成员 · 账号 · CLI 工具 · 外部事件）",
  };
}

function NavRailPluginButtons({
  pluginSlots,
  activePluginKey,
  onOpenPluginSlot,
}: {
  pluginSlots: ActivePluginSlot[];
  activePluginKey: string | null;
  onOpenPluginSlot?: (slot: ActivePluginSlot) => void;
}) {
  return (
    <>
      {pluginSlots.map((slot) => {
        const active = activePluginKey === slot.key;
        return (
          <button
            key={slot.key}
            type="button"
            className={`nav-rail-btn${active ? " is-selected" : ""}`}
            title={slot.title}
            aria-label={slot.title}
            aria-current={active ? "page" : undefined}
            onClick={() => onOpenPluginSlot?.(slot)}
          >
            <Puzzle size={16} strokeWidth={1.85} />
          </button>
        );
      })}
    </>
  );
}

function NavRailTools({
  props,
  titles,
  showDataNav,
  pluginSlots,
}: {
  props: NavRailProps;
  titles: ReturnType<typeof buildNavRailTitles>;
  showDataNav: boolean;
  pluginSlots: ActivePluginSlot[];
}) {
  const { isEn, t } = useI18n();
  return (
    <div className="nav-rail-tools no-scrollbar">
      <button
        type="button"
        className={`nav-rail-btn${props.worksActive ? " is-selected" : ""}`}
        title={titles.worksTitle}
        aria-label={t("nav.works")}
        aria-current={props.worksActive ? "page" : undefined}
        onClick={props.onOpenWorks}
      >
        <Layers size={16} strokeWidth={1.85} />
      </button>
      <button
        type="button"
        className={`nav-rail-btn${props.libraryActive ? " is-selected" : ""}`}
        title={titles.libraryTitle}
        aria-label={t("nav.library")}
        aria-current={props.libraryActive ? "page" : undefined}
        onClick={props.onOpenLibrary}
      >
        <BookMarked size={16} strokeWidth={1.85} />
      </button>
      <button
        type="button"
        className={`nav-rail-btn${props.usageActive ? " is-selected" : ""}`}
        title={isEn ? "Usage, cost & local quotas" : "用量、花费与本机订阅额度"}
        aria-label={t("nav.usage")}
        aria-current={props.usageActive ? "page" : undefined}
        onClick={props.onOpenUsage}
      >
        <BarChart3 size={16} strokeWidth={1.85} />
      </button>
      {showDataNav && (
        <button
          type="button"
          className={`nav-rail-btn${props.dataActive ? " is-selected" : ""}`}
          title={titles.dataTitle}
          aria-label={t("nav.data")}
          aria-current={props.dataActive ? "page" : undefined}
          onClick={props.onOpenData}
        >
          <Database size={16} strokeWidth={1.85} />
          {props.dataLivePulse && <span className="nav-rail-dot is-green" aria-hidden="true" />}
        </button>
      )}
      <button
        type="button"
        className={`nav-rail-btn${props.schedulesActive ? " is-selected" : ""}`}
        title={titles.schedulesTitle}
        aria-label={t("nav.schedules")}
        aria-current={props.schedulesActive ? "page" : undefined}
        onClick={props.onOpenSchedules}
      >
        <Clock size={16} strokeWidth={1.85} />
        {props.schedulesRunning && <WorkingIndicator size={10} className="nav-rail-working" />}
        {shouldShowSchedulesErrorDot(props) && (
          <span className="nav-rail-dot is-error" aria-hidden="true" />
        )}
      </button>
      {props.onOpenFriends && (
        <button
          type="button"
          className={`nav-rail-btn${props.friendsActive ? " is-selected" : ""}`}
          title={titles.friendsTitle}
          aria-label={t("nav.friends")}
          aria-current={props.friendsActive ? "page" : undefined}
          onClick={props.onOpenFriends}
        >
          <Users size={16} strokeWidth={1.85} />
          {shouldShowFriendsNavDot(props) && (
            <span className="nav-rail-dot is-blue" aria-hidden="true" />
          )}
        </button>
      )}
      <NavRailPluginButtons
        pluginSlots={pluginSlots}
        activePluginKey={props.activePluginKey ?? null}
        onOpenPluginSlot={props.onOpenPluginSlot}
      />
    </div>
  );
}

export function NavRail(props: NavRailProps) {
  const {
    chatActive,
    chatUnreadCount = 0,
    dataActive,
    dataCount = 0,
    settingsOpen = false,
    cliUpdatableCount = 0,
    onOpenChat,
    onOpenSettings,
  } = props;
  const pluginSlots = usePluginSlots("sidebar_nav");
  const { L, isEn, t } = useI18n();
  const showDataNav = shouldShowDataNav(dataCount, dataActive);
  const titles = buildNavRailTitles(props, isEn);

  return (
    <nav className="nav-rail" aria-label={L("主功能导航", "Main navigation")}>
      <div className="nav-rail-top">
        <button
          type="button"
          className={`nav-rail-btn${chatActive ? " is-selected" : ""}`}
          title={titles.chatTitle}
          aria-label={L("对话与话题", "Chat & Topics")}
          aria-current={chatActive ? "page" : undefined}
          onClick={onOpenChat}
        >
          <MessageSquare size={16} strokeWidth={1.85} />
          {!chatActive && chatUnreadCount > 0 && (
            <span className="nav-rail-dot is-blue" aria-hidden="true" />
          )}
        </button>
      </div>

      <div className="nav-rail-sep" aria-hidden="true" />

      <NavRailTools
        props={props}
        titles={titles}
        showDataNav={showDataNav}
        pluginSlots={pluginSlots}
      />

      <div className="nav-rail-bottom">
        <button
          type="button"
          className={`nav-rail-btn${settingsOpen ? " is-selected" : ""}`}
          title={titles.settingsTitle}
          aria-label={t("nav.settings")}
          onClick={onOpenSettings}
        >
          <Settings size={16} strokeWidth={1.85} />
          {cliUpdatableCount > 0 && <span className="nav-rail-dot is-blue" aria-hidden="true" />}
        </button>
      </div>
    </nav>
  );
}
