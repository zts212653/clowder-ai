import { ArrowUp, Compass, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PluginInfo } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { toast } from "../lib/toast";
import { SettingsHeader } from "../ui/SettingsHeader";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { DiscoverPluginsView } from "./plugins/DiscoverPluginsView";
import { InstalledPluginsView } from "./plugins/InstalledPluginsView";
import { PluginAddPopover, type PluginAddPrefill } from "./plugins/PluginAddPopover";
import { PluginSettingsSubpage } from "./plugins/PluginSettingsSubpage";
import { usePluginsActions, type PluginNotice } from "./plugins/usePluginsActions";
import "./PluginsSettingsTab.css";
import "./plugins/PluginSettingsSubpage.css";

export { renderPluginIcon } from "./plugins/PluginIcon";

interface PluginsSettingsTabProps {
  initialPluginId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

type PluginsSubView = "installed" | "discover";

interface PluginsHeaderActionsProps {
  view: PluginsSubView;
  updatableCount: number;
  updateBusy: boolean;
  discoverInstallBusy: boolean;
  updatingId: string | null;
  checking: boolean;
  discoverLoading: boolean;
  addOpen: boolean;
  addBtnRef: RefObject<HTMLButtonElement | null>;
  onUpdateAll: () => void;
  onRefresh: () => void;
  onToggleAdd: () => void;
}

function PluginsHeaderActions({
  view,
  updatableCount,
  updateBusy,
  discoverInstallBusy,
  updatingId,
  checking,
  discoverLoading,
  addOpen,
  addBtnRef,
  onUpdateAll,
  onRefresh,
  onToggleAdd,
}: PluginsHeaderActionsProps) {
  const { L } = useI18n();
  const refreshTitle =
    view === "installed"
      ? L("重载目录并检查更新", "Reload directory and check updates")
      : L("重新扫描插件源", "Rescan plugin sources");

  return (
    <>
      {updatableCount > 0 && (
        <button
          type="button"
          className="btn subtle btn-sm"
          disabled={updateBusy || discoverInstallBusy}
          onClick={onUpdateAll}
        >
          <ArrowUp size={13} />
          <span>
            {updatingId === "__all__"
              ? L("更新中…", "Updating…")
              : L(`全部更新 (${updatableCount})`, `Update all (${updatableCount})`)}
          </span>
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        title={refreshTitle}
        aria-label={refreshTitle}
        disabled={view === "installed" ? updateBusy : discoverLoading}
        onClick={onRefresh}
      >
        <RefreshSpinner
          active={(view === "installed" && checking) || (view === "discover" && discoverLoading)}
          size={14}
        />
      </button>
      <button
        ref={addBtnRef}
        type="button"
        className="btn primary btn-sm"
        aria-expanded={addOpen}
        onClick={onToggleAdd}
      >
        <Plus size={13} />
        <span>{L("添加", "Add")}</span>
      </button>
    </>
  );
}

function PluginsViewTabs({
  view,
  installedCount,
  onSelect,
}: {
  view: PluginsSubView;
  installedCount: number;
  onSelect: (next: PluginsSubView) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="seg" role="tablist" aria-label={L("插件视图切换", "Plugins view")}>
      <button
        type="button"
        role="tab"
        aria-selected={view === "installed"}
        className={`seg-btn${view === "installed" ? " is-active" : ""}`}
        onClick={() => onSelect("installed")}
      >
        <span>{L("已安装", "Installed")}</span>
        {installedCount > 0 && <span className="plg-seg-count">{installedCount}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={view === "discover"}
        className={`seg-btn${view === "discover" ? " is-active" : ""}`}
        onClick={() => onSelect("discover")}
      >
        <Compass size={12} />
        <span>{L("发现", "Discover")}</span>
      </button>
    </div>
  );
}

function useInitialPluginLocate(
  initialPluginId: string | undefined,
  loading: boolean,
  hasLoadError: boolean,
  targetSwitch: RefObject<HTMLButtonElement | null>,
  setExpandedId: (id: string | null) => void,
  setDiscoverQuery: (q: string) => void,
  setView: (v: PluginsSubView) => void,
) {
  const located = useRef(false);
  useEffect(() => {
    if (!initialPluginId || located.current || loading || hasLoadError) return;
    located.current = true;
    if (targetSwitch.current) {
      setExpandedId(initialPluginId);
      targetSwitch.current.focus();
      targetSwitch.current.scrollIntoView({ block: "center" });
    } else {
      setDiscoverQuery(initialPluginId);
      setView("discover");
    }
  }, [initialPluginId, loading, hasLoadError, targetSwitch, setExpandedId, setDiscoverQuery, setView]);
}

function PluginsSettingsBody({
  view,
  actions,
  expandedId,
  initialPluginId,
  targetSwitch,
  resetFilterTick,
  discoverQuery,
  installedByID,
  installedIDSet,
  setExpandedId,
  onOpenSettings,
  setView,
  setDiscoverQuery,
  handleReinstall,
}: {
  view: PluginsSubView;
  actions: ReturnType<typeof usePluginsActions>;
  expandedId: string | null;
  initialPluginId?: string;
  targetSwitch: RefObject<HTMLButtonElement | null>;
  resetFilterTick: number;
  discoverQuery: string;
  installedByID: Map<string, PluginInfo>;
  installedIDSet: Set<string>;
  setExpandedId: (id: string | null) => void;
  onOpenSettings: (id: string) => void;
  setView: (v: PluginsSubView) => void;
  setDiscoverQuery: (q: string) => void;
  handleReinstall: (p: PluginInfo) => void;
}) {
  return (
    <div className="settings-body plg-body">
      {view === "installed" ? (
        <InstalledPluginsView
          plugins={actions.plugins} pluginsDir={actions.pluginsDir} loading={actions.loading}
          expandedId={expandedId} initialPluginId={initialPluginId} targetSwitchRef={targetSwitch}
          updates={actions.updates} updateBusy={actions.updateBusy} checking={actions.checking}
          updatingId={actions.updatingId} togglingId={actions.togglingId} removingId={actions.removingId}
          authenticatingSourceId={actions.authenticatingSourceId}
          resetFilterTick={resetFilterTick} onToggleExpand={setExpandedId}
          onOpenSettings={onOpenSettings}
          onGoDiscover={() => setView("discover")} onUpdate={(id) => void actions.handleUpdate(id)}
          onToggle={(p) => void actions.handleToggle(p)} onRefreshOne={(id) => void actions.handleRefreshInstalled(id)}
          onAuthenticateUpdate={(id, item) => void actions.handleAuthenticatePluginUpdate(id, item)}
          onReinstall={handleReinstall} onRemove={(p) => void actions.handleRemove(p)}
        />
      ) : (
        <DiscoverPluginsView
          discoverData={actions.discoverData} discoverLoading={actions.discoverLoading}
          discoverRefreshing={actions.discoverRefreshing} discoverError={actions.discoverError}
          discoverQuery={discoverQuery} installedByID={installedByID} installedIDSet={installedIDSet}
          installedLoaded={!actions.loading}
          installingDiscover={actions.installingDiscover}
          discoverInstallErrors={actions.discoverInstallErrors}
          authenticatingSourceId={actions.authenticatingSourceId}
          updateBusy={actions.updateBusy}
          onQueryChange={setDiscoverQuery} onInstall={(item) => void actions.handleInstallDiscovered(item)}
          onAuthenticateSource={(src) => void actions.handleAuthenticateSource(src)}
          onRetry={() => void actions.loadDiscover({ refresh: true })}
        />
      )}
    </div>
  );
}

export function PluginsSettingsTab({ initialPluginId, onClose, onChanged }: PluginsSettingsTabProps) {
  const { L } = useI18n();
  const [view, setView] = useState<PluginsSubView>("installed");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [configPluginId, setConfigPluginId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addPrefill, setAddPrefill] = useState<PluginAddPrefill | null>(null);
  const [discoverQuery, setDiscoverQuery] = useState("");
  const [hasLoadError, setHasLoadError] = useState(false);
  const [resetFilterTick, setResetFilterTick] = useState(0);

  const addBtnRef = useRef<HTMLButtonElement>(null);
  const targetSwitch = useRef<HTMLButtonElement>(null);
  const prefillSeq = useRef(0);

  const handleViewNoticeTarget = useCallback((targetId: string) => {
    setConfigPluginId(null);
    setView("installed");
    setResetFilterTick((t) => t + 1);
    setExpandedId(targetId);
    requestAnimationFrame(() =>
      document.getElementById(`plugin-row-${targetId}`)?.scrollIntoView({ block: "center" }),
    );
  }, []);

  const handlePluginNotice = useCallback((next: PluginNotice | null) => {
    if (!next) {
      setHasLoadError(false);
      return;
    }
    setHasLoadError(next.kind === "err");
    const action = next.target
      ? { label: L("查看", "View"), onClick: () => handleViewNoticeTarget(next.target!) }
      : undefined;
    if (next.kind === "err") toast.error(next.text, { action });
    else toast.success(next.text, { action });
  }, [L, handleViewNoticeTarget]);

  const handleAfterInstall = useCallback((firstInstalledId?: string) => {
    setAddOpen(false);
    setView("installed");
    if (firstInstalledId) setExpandedId(firstInstalledId);
  }, []);

  const handleAfterRemove = useCallback((removedId: string) => {
    setExpandedId((prev) => (prev === removedId ? null : prev));
    setConfigPluginId((prev) => (prev === removedId ? null : prev));
  }, []);

  const actions = usePluginsActions({
    view,
    onNotice: handlePluginNotice,
    onChanged,
    onAfterInstall: handleAfterInstall,
    onAfterRemove: handleAfterRemove,
  });

  useInitialPluginLocate(
    initialPluginId, actions.loading, hasLoadError, targetSwitch, setExpandedId, setDiscoverQuery, setView,
  );

  const installedByID = useMemo(() => new Map(actions.plugins.map((p) => [p.id, p])), [actions.plugins]);
  const installedIDSet = useMemo(() => new Set(installedByID.keys()), [installedByID]);

  const handleReinstall = useCallback((p: PluginInfo) => {
    setConfigPluginId(null);
    setAddPrefill({
      key: ++prefillSeq.current,
      source: p.source ?? "",
      subpath: p.subpath ?? "",
      ref: p.ref ?? "",
      showAdvanced: !!p.subpath || !!p.ref,
    });
    setAddOpen(true);
  }, []);

  const handleCloseAddPopover = useCallback(() => setAddOpen(false), []);
  const handleSelectView = (next: PluginsSubView) => { setView(next); setAddOpen(false); setConfigPluginId(null); };

  const configPlugin = configPluginId ? installedByID.get(configPluginId) : undefined;
  if (configPlugin && (configPlugin.settings?.length ?? 0) > 0) {
    return (
      <PluginSettingsSubpage
        plugin={configPlugin}
        upd={actions.updates[configPlugin.id]}
        isBusy={actions.updateBusy || actions.togglingId === configPlugin.id || actions.removingId === configPlugin.id}
        checking={actions.checking}
        removing={actions.removingId === configPlugin.id}
        authenticatingSourceId={actions.authenticatingSourceId}
        onBack={() => setConfigPluginId(null)}
        onClose={onClose}
        onToggle={(p) => void actions.handleToggle(p)}
        onRefreshOne={(id) => void actions.handleRefreshInstalled(id)}
        onAuthenticateUpdate={(id, item) => void actions.handleAuthenticatePluginUpdate(id, item)}
        onReinstall={handleReinstall}
        onRemove={(p) => void actions.handleRemove(p)}
        onSaved={(list, rev) => {
          actions.applyPlugins(list, rev);
          onChanged?.();
        }}
      />
    );
  }

  return (
    <div className="plg-tab-wrap">
      <SettingsHeader
        title={L("插件", "Plugins")}
        onClose={onClose}
        extra={<PluginsViewTabs view={view} installedCount={actions.plugins.length} onSelect={handleSelectView} />}
        actions={
          <PluginsHeaderActions
            view={view} updatableCount={actions.updatableIds.length} updateBusy={actions.updateBusy}
            discoverInstallBusy={actions.installingDiscover.size > 0}
            updatingId={actions.updatingId} checking={actions.checking}
            discoverLoading={actions.discoverLoading || actions.discoverRefreshing}
            addOpen={addOpen} addBtnRef={addBtnRef} onUpdateAll={() => void actions.handleUpdate()}
            onRefresh={() => view === "installed" ? void actions.handleRefreshInstalled() : void actions.loadDiscover({ refresh: true })}
            onToggleAdd={() => setAddOpen((v) => !v)}
          />
        }
      />

      <PluginAddPopover
        open={addOpen} prefill={addPrefill} addBtnRef={addBtnRef} view={view}
        installing={actions.installing}
        onClose={handleCloseAddPopover} onGoDiscover={() => handleSelectView("discover")}
        onSubmit={actions.handleInstall}
      />

      <PluginsSettingsBody
        view={view} actions={actions} expandedId={expandedId}
        initialPluginId={initialPluginId} targetSwitch={targetSwitch}
        resetFilterTick={resetFilterTick} discoverQuery={discoverQuery}
        installedByID={installedByID} installedIDSet={installedIDSet}
        setExpandedId={setExpandedId} onOpenSettings={setConfigPluginId}
        setView={setView}
        setDiscoverQuery={setDiscoverQuery} handleReinstall={handleReinstall}
      />
    </div>
  );
}
