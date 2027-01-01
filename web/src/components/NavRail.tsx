import { useResetReminders } from "../lib/quotaDisplay";
import {
  BarChart3,
  BookMarked,
  Clock,
  Database,
  Layers,
  LocateFixed,
  Puzzle,
  Settings,
  Users,
} from "lucide-react";
import { ChatBubbleIcon } from "../ui/ChatBubbleIcon";
import { usePluginSlots, type ActivePluginSlot } from "../ui/PluginViewFrame";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import { useI18n } from "../lib/i18n";
import {
  buildDataNavTitle,
  buildFriendsNavTitle,
  buildSchedulesNavTitle,
  buildWorkspaceNavTitle,
  getFriendsNavBadgeCount,
  shouldShowFriendsNavDot,
  shouldShowSchedulesErrorDot,
} from "../lib/navRail";
import "./NavRail.css";

interface NavRailProps {
  sidebarCollapsed?: boolean;
  workspaceActive?: boolean;
  workspaceAttentionCount?: number;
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
  friendsUnreadCount?: number;
  friendsHasAttention?: boolean;
  activePluginKey?: string | null;
  settingsOpen?: boolean;
  cliUpdatableCount?: number;
  onOpenWorkspace?: () => void;
  onOpenWorks: () => void;
  onOpenLibrary?: () => void;
  onOpenUsage: () => void;
  onOpenData: () => void;
  onOpenSchedules: () => void;
  onOpenFriends?: () => void;
  onOpenPluginSlot?: (slot: ActivePluginSlot) => void;
  onLocateTopic?: () => void;
  onOpenSettings: () => void;
}

function buildNavRailTitles(props: NavRailProps, isEn: boolean) {
  const {
    workspaceAttentionCount = 0,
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
    friendsUnreadCount = 0,
    friendsHasAttention = false,
    cliUpdatableCount = 0,
  } = props;

  return {
    workspaceTitle: buildWorkspaceNavTitle(workspaceAttentionCount, isEn),
    worksTitle: isEn
      ? worksCount > 0
        ? `Works · ${worksCount}`
        : "Works"
      : worksCount > 0
        ? `作品 · ${worksCount}`
        : "作品",
    libraryTitle: isEn
      ? libraryCount > 0
        ? `Library · ${libraryCount}`
        : "Library"
      : libraryCount > 0
        ? `资源库 · ${libraryCount}`
        : "资源库",
    dataTitle: buildDataNavTitle({ dataCount, dataLivePulse }, isEn),
    schedulesTitle: buildSchedulesNavTitle(
      { schedulesCount, schedulesRunning, schedulesErrorCount },
      isEn,
    ),
    friendsTitle: buildFriendsNavTitle(
      {
        friendsCount,
        friendsOnlineCount,
        friendsPendingCount,
        friendsUnreadCount,
        friendsHasAttention,
      },
      isEn,
    ),
    settingsTitle: isEn
      ? cliUpdatableCount > 0
        ? `Settings (${cliUpdatableCount} CLI updates available)`
        : "Settings"
      : cliUpdatableCount > 0
        ? `设置（${cliUpdatableCount} 个 CLI 有新版本）`
        : "设置",
  };
}

function NavRailBadge({ count }: { count: number }) {
  return (
    <span className="nav-rail-badge" aria-hidden="true">
      {count > 99 ? "99+" : count}
    </span>
  );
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

const hasSidebar = (props: NavRailProps) => !props.friendsActive && !props.sidebarCollapsed;

function NavRailTools({
  props,
  titles,
  pluginSlots,
}: {
  props: NavRailProps;
  titles: ReturnType<typeof buildNavRailTitles>;
  pluginSlots: ActivePluginSlot[];
}) {
  const { isEn, t } = useI18n();
  const soon = useResetReminders().length > 0 && !props.usageActive;
  const friendsBadge = getFriendsNavBadgeCount(props);
  // While the sidebar is visible, its inbox row already shows this count.
  const workspaceBadge = hasSidebar(props) ? 0 : (props.workspaceAttentionCount ?? 0);
  const hasTopSpaceGroup = Boolean(props.onOpenWorkspace || props.onOpenFriends);

  return (
    <div className="nav-rail-tools no-scrollbar">
      {props.onOpenWorkspace && (
        <button
          type="button"
          className={`nav-rail-btn${props.workspaceActive ? " is-selected" : ""}`}
          title={titles.workspaceTitle}
          aria-label={t("nav.workspace")}
          aria-current={props.workspaceActive ? "page" : undefined}
          onClick={props.onOpenWorkspace}
        >
          <ChatBubbleIcon size={16} strokeWidth={1.85} />
          {workspaceBadge > 0 && <NavRailBadge count={workspaceBadge} />}
        </button>
      )}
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
          {friendsBadge > 0 ? (
            <NavRailBadge count={friendsBadge} />
          ) : (
            shouldShowFriendsNavDot(props) && (
              <span className="nav-rail-dot is-error" aria-hidden="true" />
            )
          )}
        </button>
      )}
      {hasTopSpaceGroup && <div className="nav-rail-sep" aria-hidden="true" />}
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
      {props.onOpenLibrary && (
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
      )}
      <button
        type="button"
        className={`nav-rail-btn${props.usageActive ? " is-selected" : ""}`}
        title={soon ? (isEn ? "Unused quota resets soon" : "有闲置订阅额度即将重置") : t("nav.usage")}
        aria-label={t("nav.usage")}
        aria-current={props.usageActive ? "page" : undefined}
        onClick={props.onOpenUsage}
      >
        <BarChart3 size={16} strokeWidth={1.85} />
        {soon && <span className="nav-rail-dot is-amber" aria-hidden="true" />}
      </button>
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
    settingsOpen = false,
    cliUpdatableCount = 0,
    onLocateTopic,
    onOpenSettings,
  } = props;
  const pluginSlots = usePluginSlots("sidebar_nav");
  const { L, isEn, t } = useI18n();
  const titles = buildNavRailTitles(props, isEn);

  return (
    <nav className={`nav-rail${hasSidebar(props) ? " is-divided" : ""}`} aria-label={L("主功能导航", "Main navigation")}>
      <NavRailTools
        props={props}
        titles={titles}
        pluginSlots={pluginSlots}
      />

      <div className="nav-rail-bottom">
        {onLocateTopic && (
          <button
            type="button"
            className="nav-rail-btn nav-rail-locate"
            title={L("在侧栏定位当前话题", "Reveal current topic in sidebar")}
            aria-label={L("在侧栏定位当前话题", "Reveal current topic in sidebar")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onLocateTopic}
          >
            <LocateFixed size={16} strokeWidth={1.85} aria-hidden="true" />
          </button>
        )}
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
