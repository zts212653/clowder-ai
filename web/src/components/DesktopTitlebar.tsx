import { WorkingIndicator } from "../ui/WorkingIndicator";
import {
  AlertCircle, ArrowUp, Bell, BellOff, CheckCircle2, FileText, Globe, PanelRight, RefreshCw, Search,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import {
  applyAppUpdate, getAppUpdateState, openUpdateModal, subscribeAppUpdateState,
} from "../lib/appUpdate";
import {
  closeDesktopWindow,
  minimiseDesktopWindow,
  toggleMaximiseDesktopWindow,
  triggerNativeResize,
  triggerNativeTitlebarDoubleClick,
  triggerNativeWindowDrag,
  type DesktopWindowState,
  type NativeResizeEdge,
} from "../lib/desktopBridge";
import { subscribeSyncedDesktopWindowState } from "../lib/desktopSystem";
import { getBrandIconSrc, getThemeDarkSnapshot, subscribeThemeDark } from "../lib/notifications";
import { projectTitlebarUpdate, type TitlebarUpdateTone } from "../lib/titlebarUpdate";
import { useI18n } from "../lib/i18n";
import type { SidebarCollapse } from "../lib/sidebarCollapse";
import { SidebarToggle } from "./SidebarToggle";
import "./DesktopTitlebar.css";

interface ScenePaneToggleProps {
  /** False on pages without a right pane. */
  available: boolean;
  open: boolean;
  tabCount: number;
  toggle: () => void;
}

interface DesktopTitlebarProps {
  platform: string;
  prefs: SidebarCollapse;
  onNewTopic: () => void;
  scenePane: ScenePaneToggleProps;
  notificationsMuted: boolean;
  onToggleMute: () => void;
  onOpenSearch: () => void;
  onOpenQuickBrowser?: () => void;
  hostSwitcher?: ReactNode;
}

const INTERACTIVE_SELECTOR = "button, a, input, textarea, select, [data-no-drag='true']";
const WIN_DRAG_THRESHOLD_PX = 3;
const RESIZE_EDGES: readonly NativeResizeEdge[] = ["n", "s", "w", "e", "nw", "ne", "sw", "se"];

function DesktopWindowResizeEdges() {
  return (
    <>
      {RESIZE_EDGES.map((edge) => (
        <div
          key={edge}
          className="dt-resize-edge"
          data-edge={edge}
          aria-hidden="true"
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            triggerNativeResize(edge);
          }}
        />
      ))}
    </>
  );
}

const UPDATE_ICON: Record<TitlebarUpdateTone, typeof ArrowUp | null> = {
  update: ArrowUp, busy: null, warn: AlertCircle, ready: CheckCircle2, reload: RefreshCw, error: AlertCircle,
};

function DesktopWindowControls({ maximised }: { maximised: boolean }) {
  const { L } = useI18n();
  return (
    <div
      className="dt-win-controls"
      data-no-drag="true"
      role="group"
      aria-label={L("窗口控制", "Window controls")}
    >
      <button
        type="button"
        className="dt-win-btn"
        title={L("最小化", "Minimize")}
        aria-label={L("最小化", "Minimize")}
        onClick={() => void minimiseDesktopWindow()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 5h8" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
      <button
        type="button"
        className="dt-win-btn"
        title={maximised ? L("还原", "Restore") : L("最大化", "Maximize")}
        aria-label={maximised ? L("还原", "Restore") : L("最大化", "Maximize")}
        onClick={() => void toggleMaximiseDesktopWindow()}
      >
        {maximised ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M3 2.5h4.5a1 1 0 0 1 1 1V8" fill="none" stroke="currentColor" strokeWidth="1" />
            <rect
              x="1.5"
              y="3.5"
              width="5.5"
              height="5.5"
              rx="0.8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect
              x="1.5"
              y="1.5"
              width="7"
              height="7"
              rx="0.9"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="dt-win-btn is-close"
        title={L("关闭窗口（隐藏到系统托盘）", "Close window (minimize to tray)")}
        aria-label={L("关闭窗口", "Close window")}
        onClick={() => void closeDesktopWindow()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.05" />
        </svg>
      </button>
    </div>
  );
}

function DesktopTitlebarUpdatePill({
  view,
  onHandleUpdate,
}: {
  view: NonNullable<ReturnType<typeof projectTitlebarUpdate>>;
  onHandleUpdate: () => void;
}) {
  const { L } = useI18n();
  const Glyph = UPDATE_ICON[view.tone];
  return (
    <div
      className="dt-update"
      data-tone={view.tone}
      data-no-drag="true"
      role="group"
      aria-label={L("应用更新", "App updates")}
    >
      <button
        type="button"
        className="dt-update-main"
        title={view.hint}
        aria-label={view.hint}
        onClick={onHandleUpdate}
      >
        {Glyph ? (
          <Glyph size={12.5} strokeWidth={2} aria-hidden="true" />
        ) : (
          <WorkingIndicator tone="inherit" size={12.5} />
        )}
        <span className="dt-update-label">{view.label}</span>
        <span className="dt-update-label-compact">{view.short}</span>
      </button>
      {view.tone === "update" && view.apply && (
        <button
          type="button"
          className="dt-update-details"
          title={L("查看更新日志", "View release notes")}
          aria-label={L("查看更新日志", "View release notes")}
          onClick={() => openUpdateModal()}
        >
          <FileText size={11.5} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function useDesktopWindowState() {
  const [winState, setWinState] = useState<DesktopWindowState>({
    maximised: false,
    fullscreen: false,
    focused: true,
  });

  useEffect(() => {
    const { unsubscribe } = subscribeSyncedDesktopWindowState(setWinState);
    return unsubscribe;
  }, []);

  return winState;
}

function ScenePaneToggle({ available, open, tabCount, toggle }: ScenePaneToggleProps) {
  const { L } = useI18n();
  const label = open
    ? L("收起右侧栏", "Hide right panel")
    : tabCount > 0
      ? L(`展开右侧栏（${tabCount} 个已打开标签）`, `Show right panel (${tabCount} open tabs)`)
      : L("展开右侧栏", "Show right panel");
  return (
    <button
      type="button"
      className={`dt-tool-btn dt-fade${available ? "" : " is-hidden"}`}
      data-no-drag="true"
      title={label}
      aria-label={label}
      aria-expanded={open}
      onClick={toggle}
    >
      <PanelRight size={14} />
      {!open && tabCount > 0 && <span className="dt-tab-dot" aria-hidden="true" />}
    </button>
  );
}

function DesktopTitlebarLeft({ isMac, children }: { isMac: boolean; children: ReactNode }) {
  const isDark = useSyncExternalStore(subscribeThemeDark, getThemeDarkSnapshot, () => false);
  return (
    <div className="dt-left">
      {isMac ? (
        <div className="dt-mac-traffic-spacer" aria-hidden="true" />
      ) : (
        <div className="dt-brand">
          <img
            className="dt-brand-icon"
            src={getBrandIconSrc("favicon", isDark)}
            alt=""
            width={16}
            height={16}
            draggable={false}
          />
          <span className="dt-brand-name">Clowder AI</span>
        </div>
      )}
      {children}
    </div>
  );
}

function DesktopTitlebarRightActions({
  view,
  quickBrowserShortcutLabel,
  notificationsMuted,
  isWindows,
  maximised,
  hostSwitcher,
  scenePane,
  onHandleUpdate,
  onOpenQuickBrowser,
  onToggleMute,
}: {
  view: ReturnType<typeof projectTitlebarUpdate>;
  quickBrowserShortcutLabel: string;
  notificationsMuted: boolean;
  isWindows: boolean;
  maximised: boolean;
  hostSwitcher?: ReactNode;
  scenePane: ScenePaneToggleProps;
  onHandleUpdate: () => void;
  onOpenQuickBrowser?: () => void;
  onToggleMute: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="dt-right">
      <div className={`dt-right-main${scenePane.available ? " has-corner" : ""}`}>
        {view && <DesktopTitlebarUpdatePill view={view} onHandleUpdate={onHandleUpdate} />}

        {onOpenQuickBrowser && (
          <button
            type="button"
            className="dt-tool-btn"
            data-no-drag="true"
            title={L(`随手看网页（${quickBrowserShortcutLabel}）`, `Quick browser (${quickBrowserShortcutLabel})`)}
            aria-label={L(`随手看网页（${quickBrowserShortcutLabel}）`, `Quick browser (${quickBrowserShortcutLabel})`)}
            onClick={onOpenQuickBrowser}
          >
            <Globe size={14} />
          </button>
        )}

        {hostSwitcher}

        <button
          type="button"
          className={`dt-tool-btn${notificationsMuted ? " is-muted" : ""}`}
          data-no-drag="true"
          title={
            notificationsMuted
              ? L("提醒已静音 · 点击恢复桌面通知与提示音", "Notifications muted · Click to unmute")
              : L("临时静音（暂停桌面通知与提示音）", "Mute notifications and alert sound")
          }
          aria-label={notificationsMuted ? L("恢复提醒", "Unmute notifications") : L("临时静音", "Mute notifications")}
          aria-pressed={notificationsMuted}
          onClick={onToggleMute}
        >
          {notificationsMuted ? <BellOff size={14} /> : <Bell size={14} />}
        </button>
      </div>
      <div className="dt-corner">
        <ScenePaneToggle {...scenePane} />
      </div>
      {isWindows && <DesktopWindowControls maximised={maximised} />}
    </div>
  );
}

export function DesktopTitlebar({
  platform,
  prefs,
  onNewTopic,
  scenePane,
  notificationsMuted,
  onToggleMute,
  onOpenSearch,
  onOpenQuickBrowser,
  hostSwitcher,
}: DesktopTitlebarProps) {
  const { L } = useI18n();
  const isMac = platform === "darwin";
  const isWindows = platform === "windows";
  const update = useSyncExternalStore(subscribeAppUpdateState, getAppUpdateState, getAppUpdateState);
  const view = projectTitlebarUpdate(update);
  const applyingRef = useRef(false);
  const cancelPendingWinDragRef = useRef<(() => void) | null>(null);
  const winState = useDesktopWindowState();

  useEffect(() => () => {
    cancelPendingWinDragRef.current?.();
  }, []);

  const isInteractiveTarget = (target: EventTarget | null): boolean =>
    target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null;

  const armWindowsDrag = (startX: number, startY: number) => {
    cancelPendingWinDragRef.current?.();
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", cleanup, true);
      window.removeEventListener("blur", cleanup);
      if (cancelPendingWinDragRef.current === cleanup) {
        cancelPendingWinDragRef.current = null;
      }
    };
    const onMove = (ev: globalThis.MouseEvent) => {
      if ((ev.buttons & 1) === 0) {
        cleanup();
        return;
      }
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < WIN_DRAG_THRESHOLD_PX) return;
      cleanup();
      triggerNativeWindowDrag();
    };
    cancelPendingWinDragRef.current = cleanup;
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", cleanup, true);
    window.addEventListener("blur", cleanup);
  };

  const handleMouseDown = (e: MouseEvent<HTMLElement>) => {
    if (e.button !== 0 || e.detail !== 1 || isInteractiveTarget(e.target)) return;
    if (isMac) {
      triggerNativeWindowDrag();
      return;
    }
    // Defer Windows native drag until pointer moves so single focus clicks and
    // double-click maximize never enter Win32's modal SC_MOVE loop prematurely.
    if (isWindows) armWindowsDrag(e.clientX, e.clientY);
  };

  const handleDoubleClick = (e: MouseEvent<HTMLElement>) => {
    if (e.button !== 0 || isInteractiveTarget(e.target)) return;
    cancelPendingWinDragRef.current?.();
    if (isMac) {
      triggerNativeTitlebarDoubleClick();
    } else if (isWindows) {
      void toggleMaximiseDesktopWindow();
    }
  };

  const shortcutLabel = isMac ? "⌘K" : "Ctrl+K";
  const quickBrowserShortcutLabel = isMac ? "⌘⇧B" : "Ctrl+Shift+B";

  const handleUpdate = () => {
    const cur = projectTitlebarUpdate(getAppUpdateState());
    if (!cur) return;
    if (!cur.apply) {
      openUpdateModal(cur.tone === "error");
      return;
    }
    if (applyingRef.current) return;
    applyingRef.current = true;
    void applyAppUpdate().finally(() => {
      applyingRef.current = false;
    });
  };

  return (
    <>
      <header
        className={`desktop-titlebar${isMac ? " is-mac" : ""}${isWindows ? " is-win" : ""}${winState.fullscreen ? " is-fullscreen" : ""}${winState.focused ? "" : " is-unfocused"}`}
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
      >
        <DesktopTitlebarLeft isMac={isMac}>
          <SidebarToggle titlebar prefs={prefs} onNewTopic={onNewTopic} />
        </DesktopTitlebarLeft>

        <button
          type="button"
          className="dt-search-pill"
          data-no-drag="true"
          title={L(`全局搜索话题与消息（${shortcutLabel}）`, `Search topics and messages (${shortcutLabel})`)}
          aria-label={L(`全局搜索话题与消息（${shortcutLabel}）`, `Search topics and messages (${shortcutLabel})`)}
          onClick={onOpenSearch}
        >
          <span className="dt-search-pill-l">
            <Search size={12.5} strokeWidth={1.9} className="dt-search-ico" />
            <span className="dt-search-placeholder">{L("查找话题与消息…", "Search topics and messages…")}</span>
          </span>
          <kbd className="dt-search-kbd">{shortcutLabel}</kbd>
        </button>

        <DesktopTitlebarRightActions
          view={view}
          quickBrowserShortcutLabel={quickBrowserShortcutLabel}
          notificationsMuted={notificationsMuted}
          isWindows={isWindows}
          maximised={winState.maximised}
          hostSwitcher={hostSwitcher}
          scenePane={scenePane}
          onHandleUpdate={handleUpdate}
          onOpenQuickBrowser={onOpenQuickBrowser}
          onToggleMute={onToggleMute}
        />
      </header>
      {isWindows && !winState.maximised && !winState.fullscreen && <DesktopWindowResizeEdges />}
    </>
  );
}
