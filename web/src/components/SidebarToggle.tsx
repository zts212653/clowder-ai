import { PanelLeft, Plus } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { formatSidebarShortcutLabel, type SidebarCollapse } from "../lib/sidebarCollapse";
import "./SidebarToggle.css";

interface SidebarToggleProps {
  prefs: SidebarCollapse;
  onNewTopic: () => void;
  /** In the desktop title bar. A browser has none, so there it takes the main island's top-left corner. */
  titlebar?: boolean;
}

/** Mirrors the right pane's toggle. Offers New Topic while the sidebar is hidden. */
export function SidebarToggle({ prefs, onNewTopic, titlebar = false }: SidebarToggleProps) {
  const { L, t } = useI18n();
  const collapsed = prefs.sidebarCollapsed;
  if (!titlebar && !prefs.sidebarCollapsible) return null;
  const shortcut = formatSidebarShortcutLabel();
  const label = collapsed
    ? L(`展开侧边栏（${shortcut}）`, `Show sidebar (${shortcut})`)
    : L(`收起侧边栏（${shortcut}）`, `Hide sidebar (${shortcut})`);
  // The title bar stays put across pages, so its buttons fade instead of unmounting.
  const classFor = (shown: boolean) => (titlebar ? `dt-tool-btn dt-fade${shown ? "" : " is-hidden"}` : "icon-btn");
  const icon = titlebar ? { size: 14 } : { size: 15, strokeWidth: 1.7 };
  const buttons = (
    <>
      <button
        type="button"
        className={classFor(prefs.sidebarCollapsible)}
        title={label}
        aria-label={label}
        aria-expanded={!collapsed}
        onClick={() => prefs.setSidebarCollapsed(!collapsed)}
      >
        <PanelLeft {...icon} />
      </button>
      {(titlebar || collapsed) && (
        <button type="button" className={classFor(collapsed)} title={t("nav.newTopic")} aria-label={t("nav.newTopic")} onClick={onNewTopic}>
          <Plus {...icon} />
        </button>
      )}
    </>
  );
  return titlebar ? buttons : <div className={`island-lead${collapsed ? " is-collapsed" : ""}`}>{buttons}</div>;
}
