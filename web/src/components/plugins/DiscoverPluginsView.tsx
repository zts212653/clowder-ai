import { AlertTriangle, ArrowUp, Check, Compass, Download, ExternalLink, LogIn, Star, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import type { DiscoveredPlugin, DiscoverSourceStatus, PluginDiscoverResponse, PluginInfo } from "../../lib/api";
import { supportsDesktopPluginAuth } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import { resolveDiscoverViewState } from "../../lib/pluginDiscoverCache";
import { filterDiscoveredPlugins, formatPluginKindLabel } from "../../lib/pluginFilter";
import { resolveDiscoveredPluginState } from "../../lib/pluginUpdates";
import { SearchField } from "../../ui/SearchField";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { PluginIcon } from "./PluginIcon";

export interface DiscoverPluginsViewProps {
  discoverData: PluginDiscoverResponse | null;
  discoverLoading: boolean;
  discoverRefreshing: boolean;
  discoverError: string | null;
  discoverQuery: string;
  installedByID: Map<string, PluginInfo>;
  installedIDSet: Set<string>;
  installedLoaded: boolean;
  installingDiscover: ReadonlyMap<string, string>;
  discoverInstallErrors: ReadonlyMap<string, string>;
  authenticatingSourceId: string | null;
  updateBusy?: boolean;
  onQueryChange: (q: string) => void;
  onInstall: (item: DiscoveredPlugin) => void;
  onAuthenticateSource: (source: DiscoverSourceStatus) => void;
  onRetry: () => void;
}

interface DiscoverControlsProps {
  discoverQuery: string;
  onQueryChange: (q: string) => void;
  kindChips: Array<{ kind: string; label: string; count: number }>;
  discoverKind: string;
  setDiscoverKind: (k: string) => void;
  discoverUninstalledOnly: boolean;
  setDiscoverUninstalledOnly: (fn: (v: boolean) => boolean) => void;
  discoverOrigin: string;
  setDiscoverOrigin: (o: string) => void;
  originOptions: SelectOption<string>[];
}

function DiscoverControls({
  discoverQuery,
  onQueryChange,
  kindChips,
  discoverKind,
  setDiscoverKind,
  discoverUninstalledOnly,
  setDiscoverUninstalledOnly,
  discoverOrigin,
  setDiscoverOrigin,
  originOptions,
}: DiscoverControlsProps) {
  const { L } = useI18n();
  return (
    <div className="plg-discover-controls">
      <SearchField
        variant="card"
        size="md"
        fullWidth
        value={discoverQuery}
        onChange={onQueryChange}
        placeholder={L(
          "搜索插件名称、ID、描述或仓库…",
          "Search plugins by name, ID, description, or repo…",
        )}
      />

      <div className="plg-filter-bar" aria-label={L("发现页筛选", "Filter discovered plugins")}>
        <div className="plg-kind-strip" role="group" aria-label={L("按类型筛选", "Filter by kind")}>
          {kindChips.map((chip) => (
            <button
              key={chip.kind || "__all__"}
              type="button"
              className={`plg-chip${discoverKind === chip.kind ? " is-on" : ""}`}
              aria-pressed={discoverKind === chip.kind}
              onClick={() => setDiscoverKind(chip.kind)}
            >
              <span>{chip.label}</span>
              <span className="plg-chip-cnt">{chip.count}</span>
            </button>
          ))}
        </div>
        <div className="plg-filter-right">
          <button
            type="button"
            className={`plg-chip${discoverUninstalledOnly ? " is-on" : ""}`}
            aria-pressed={discoverUninstalledOnly}
            onClick={() => setDiscoverUninstalledOnly((v) => !v)}
          >
            <span>{L("未安装", "Not installed")}</span>
          </button>
          <SelectField
            variant="filter"
            align="right"
            defaultValue="all"
            ariaLabel={L("按来源筛选", "Filter by source")}
            value={discoverOrigin}
            options={originOptions}
            onChange={setDiscoverOrigin}
          />
        </div>
      </div>
    </div>
  );
}

interface DiscoverPluginRowProps {
  item: DiscoveredPlugin;
  isInstalled: boolean;
  isUpdatable: boolean;
  currentVersion: string;
  isInstalling: boolean;
  needsSignIn: boolean;
  isSigningIn: boolean;
  updateBusy?: boolean;
  installError?: string;
  onInstall: (item: DiscoveredPlugin) => void;
}

function DiscoverPluginRow({
  item,
  isInstalled,
  isUpdatable,
  currentVersion,
  isInstalling,
  needsSignIn,
  isSigningIn,
  updateBusy,
  installError,
  onInstall,
}: DiscoverPluginRowProps) {
  const { L } = useI18n();
  const actionBusy = isInstalling || isSigningIn || Boolean(updateBusy);
  const showActionBtn = !isInstalled || isUpdatable;
  return (
    <div className="plg-row-wrap">
      <div className="plg-row is-static">
        <PluginIcon plugin={item} />

        <div className="plg-main">
          <div className="plg-title-line">
            <span className="plg-name">{item.name}</span>
            <span className="plg-ver">v{item.version}</span>
            {isUpdatable && currentVersion && (
              <span className="plg-tag is-accent">{`v${currentVersion} → v${item.version}`}</span>
            )}
            {item.sourceBadge ? (
              <span className={`plg-tag${item.official ? " is-accent" : ""}`}>{item.sourceBadge}</span>
            ) : item.official ? (
              <span className="plg-tag is-accent">{L("官方", "Official")}</span>
            ) : (
              <span className="plg-tag">{L("社区", "Community")}</span>
            )}
            {item.hasHook && (
              <span
                className="plg-tag"
                title={L(
                  `包含可执行 Hook 脚本：${(item.hookActions ?? []).join(", ") || "自定义逻辑"}`,
                  `Includes executable hook scripts: ${(item.hookActions ?? []).join(", ") || "custom logic"}`,
                )}
              >
                <Terminal size={10} />
                <span>Hook</span>
              </span>
            )}
          </div>
          <div className="plg-desc">{item.description || formatPluginKindLabel(item.kind)}</div>
          <div className="plg-disc-meta">
            {item.repoUrl ? (
              <a className="plg-repo-link" href={item.repoUrl} target="_blank" rel="noreferrer">
                <span>{item.repo}</span>
                <ExternalLink size={10} />
              </a>
            ) : (
              <span className="plg-repo-link">{item.repo}</span>
            )}
            {(item.stars > 0 || !item.sourceId || item.sourceId === "github") && (
              <span className="plg-stars" title="Stars">
                <Star size={10} />
                <span>{item.stars}</span>
              </span>
            )}
          </div>
        </div>

        <div className="plg-actions">
          {!showActionBtn ? (
            <span className="plg-installed-pill">
              <Check size={12} />
              <span>{L("已安装", "Installed")}</span>
            </span>
          ) : (
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={actionBusy}
              onClick={() => onInstall(item)}
            >
              {needsSignIn && !isInstalling ? (
                <LogIn size={12} />
              ) : isUpdatable ? (
                <ArrowUp size={12} />
              ) : (
                <Download size={12} />
              )}
              <span>
                {isInstalling
                  ? isUpdatable
                    ? L("更新中…", "Updating…")
                    : L("安装中…", "Installing…")
                  : isSigningIn
                    ? L("登录中…", "Signing in…")
                    : needsSignIn
                      ? isUpdatable
                        ? L("登录后更新", "Sign in & update")
                        : L("登录后安装", "Sign in & install")
                      : isUpdatable
                        ? L("更新", "Update")
                        : L("安装", "Install")}
              </span>
            </button>
          )}
        </div>
      </div>

      {showActionBtn && installError && (
        <div className="plg-disc-err" role="alert">
          <AlertTriangle size={12} />
          <span className="plg-disc-err-text">{installError}</span>
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={actionBusy}
            onClick={() => onInstall(item)}
          >
            {L("重试", "Retry")}
          </button>
        </div>
      )}
    </div>
  );
}

function DiscoverEmptyState({
  hasActiveFilter,
  onReset,
}: {
  hasActiveFilter: boolean;
  onReset: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="plg-empty is-compact">
      <Compass size={20} />
      <div className="plg-empty-title">
        {hasActiveFilter
          ? L("没有符合条件的插件", "No matching plugins")
          : L("暂未发现外部插件", "No plugins discovered yet")}
      </div>
      {hasActiveFilter ? (
        <button type="button" className="btn ghost btn-sm plg-empty-cta" onClick={onReset}>
          {L("显示全部", "Show all")}
        </button>
      ) : (
        <div className="plg-empty-sub">
          {L("在 GitHub 仓库添加", "Add the")} <code>clowder-plugin</code>{" "}
          {L("topic 并包含", "topic and a")} <code>clowder-plugin.json</code>{" "}
          {L("，即可免提交自动收录。", "manifest to a GitHub repo for automatic discovery.")}
        </div>
      )}
    </div>
  );
}

function DiscoverFootNote({
  discoverData,
  refreshing,
}: {
  discoverData: PluginDiscoverResponse | null;
  refreshing: boolean;
}) {
  const { L } = useI18n();
  const customSources = (discoverData?.sources ?? []).filter((s) => s.id !== "github");
  const sourceLabel =
    discoverData?.source === "merged" && customSources.length > 0
      ? (discoverData?.sources ?? []).map((s) => s.name).join(" · ")
      : discoverData?.source === "catalog"
        ? L("预聚合索引", "Catalog index")
        : discoverData?.source === "github"
          ? L("GitHub 实时", "Live GitHub")
          : L("本地缓存", "Local cache");
  return (
    <div className="plg-foot-note">
      <span>
        {customSources.length > 0 ? (
          <>
            {L("已聚合 ", "Aggregated from ")}
            {customSources.map((s) => s.name).join("、")}
            {L(" 与 GitHub ", " and GitHub ")}
            <code>topic:{discoverData?.topic || "clowder-plugin"}</code>
            {L("；社区插件未经审核。", "; community plugins are unreviewed.")}
          </>
        ) : (
          <>
            {L("自动收录 GitHub", "Automatically indexed from GitHub")}{" "}
            <code>topic:{discoverData?.topic || "clowder-plugin"}</code>{" "}
            {L("仓库（免 PR）；社区插件未经审核。", "repos (no PR needed); community plugins are unreviewed.")}
          </>
        )}
      </span>
      {refreshing ? (
        <span className="plg-refresh-hint">
          <RefreshSpinner active size={11} />
          <span>{L("正在更新目录…", "Updating directory…")}</span>
        </span>
      ) : (
        discoverData && <span>{sourceLabel}</span>
      )}
    </div>
  );
}

export function DiscoverPluginsView({
  discoverData,
  discoverLoading,
  discoverRefreshing,
  discoverError,
  discoverQuery,
  installedByID,
  installedIDSet,
  installedLoaded,
  installingDiscover,
  discoverInstallErrors,
  authenticatingSourceId,
  updateBusy,
  onQueryChange,
  onInstall,
  onAuthenticateSource,
  onRetry,
}: DiscoverPluginsViewProps) {
  const { L } = useI18n();
  const [discoverKind, setDiscoverKind] = useState("");
  const [discoverOrigin, setDiscoverOrigin] = useState<string>("all");
  const [discoverUninstalledOnly, setDiscoverUninstalledOnly] = useState(false);

  const installingIDSet = useMemo(() => new Set(installingDiscover.values()), [installingDiscover]);
  const authSourceByID = useMemo(() => {
    const map = new Map<string, DiscoverSourceStatus>();
    for (const s of discoverData?.sources ?? []) {
      if (s.authRequired) map.set(s.id, s);
    }
    return map;
  }, [discoverData?.sources]);
  const desktopAuthAvailable = supportsDesktopPluginAuth();

  const discoverOriginOptions = useMemo<SelectOption<string>[]>(() => {
    const base: SelectOption<string>[] = [
      { value: "all", label: L("全部来源", "All sources") },
      { value: "official", label: L("官方", "Official") },
      { value: "community", label: L("社区", "Community") },
    ];
    const sources = discoverData?.sources ?? [];
    if (sources.some((s) => s.id !== "github")) {
      for (const s of sources) {
        base.push({ value: `source:${s.id}`, label: s.name });
      }
    }
    return base;
  }, [L, discoverData?.sources]);

  const discoveredFiltered = useMemo(
    () =>
      filterDiscoveredPlugins(discoverData?.plugins ?? [], installedIDSet, {
        kind: discoverKind,
        origin: discoverOrigin,
        uninstalledOnly: discoverUninstalledOnly,
        query: discoverQuery,
      }),
    [discoverData, installedIDSet, discoverKind, discoverOrigin, discoverUninstalledOnly, discoverQuery],
  );

  const hasActiveDiscoverFilter =
    discoverKind !== "" ||
    discoverOrigin !== "all" ||
    discoverUninstalledOnly ||
    discoverQuery.trim() !== "";

  const resetDiscoverFilters = () => {
    setDiscoverKind("");
    setDiscoverOrigin("all");
    setDiscoverUninstalledOnly(false);
    onQueryChange("");
  };

  const viewState = resolveDiscoverViewState({
    data: discoverData,
    loading: discoverLoading,
    refreshing: discoverRefreshing,
    error: discoverError,
    filteredCount: discoveredFiltered.items.length,
  });

  return (
    <>
      <DiscoverControls
        discoverQuery={discoverQuery}
        onQueryChange={onQueryChange}
        kindChips={discoveredFiltered.kindChips}
        discoverKind={discoverKind}
        setDiscoverKind={setDiscoverKind}
        discoverUninstalledOnly={discoverUninstalledOnly}
        setDiscoverUninstalledOnly={setDiscoverUninstalledOnly}
        discoverOrigin={discoverOrigin}
        setDiscoverOrigin={setDiscoverOrigin}
        originOptions={discoverOriginOptions}
      />

      {viewState.bannerError && viewState.kind !== "error" && (
        <div className="plg-notice is-err" role="status">
          <AlertTriangle size={13} />
          <span>{viewState.bannerError}</span>
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={viewState.isRefreshing}
            onClick={onRetry}
          >
            {L("重试", "Retry")}
          </button>
        </div>
      )}

      {(discoverData?.sources ?? [])
        .filter((s) => s.authRequired)
        .map((src) => {
          const canLogin = Boolean(src.canBrowserAuth && supportsDesktopPluginAuth());
          const busy = authenticatingSourceId === src.id;
          const msg =
            src.authMessage ||
            L(`${src.name} 需要登录后才能浏览和安装插件`, `Sign in to ${src.name} to browse and install plugins`);
          return (
            <div key={src.id} className="plg-notice is-auth" role="status">
              <LogIn size={13} />
              <span>
                {msg}
                {!canLogin
                  ? L("（请在猫咖桌面端登录，或本机配置 Git 凭据）", " (Sign in via Clowder Desktop or configure local Git credentials)")
                  : ""}
              </span>
              {canLogin && (
                <button
                  type="button"
                  className="btn primary btn-sm"
                  disabled={authenticatingSourceId !== null}
                  onClick={() => onAuthenticateSource(src)}
                >
                  {busy ? L("登录中…", "Signing in…") : src.authLabel || L(`登录 ${src.name}`, `Sign in to ${src.name}`)}
                </button>
              )}
            </div>
          );
        })}

      {viewState.kind === "loading" ? (
        <div className="plg-empty" role="status" aria-live="polite">
          <RefreshSpinner active size={16} />
          <div className="plg-empty-title">{L("正在拉取插件目录…", "Fetching plugin directory…")}</div>
          <div className="plg-empty-sub">
            {L("正在连接 GitHub 与已启用的插件源，请稍候…", "Connecting to GitHub and enabled plugin sources…")}
          </div>
        </div>
      ) : viewState.kind === "error" ? (
        <div className="plg-empty is-compact" role="status">
          <AlertTriangle size={20} />
          <div className="plg-empty-title">{L("拉取插件目录失败", "Failed to fetch plugin directory")}</div>
          {viewState.bannerError && <div className="plg-empty-sub">{viewState.bannerError}</div>}
          <button
            type="button"
            className="btn ghost btn-sm plg-empty-cta"
            disabled={viewState.isRefreshing}
            onClick={onRetry}
          >
            {L("重试", "Retry")}
          </button>
        </div>
      ) : viewState.kind === "empty" ? (
        <DiscoverEmptyState hasActiveFilter={hasActiveDiscoverFilter} onReset={resetDiscoverFilters} />
      ) : (
        <>
          <div className="plg-list">
            {discoveredFiltered.items.map((item) => {
              const key = `${item.repo}:${item.id}`;
              const authSrc = item.sourceId ? authSourceByID.get(item.sourceId) : undefined;
              const needsSignIn = Boolean(authSrc && authSrc.canBrowserAuth && desktopAuthAvailable);
              const isSigningIn = Boolean(authSrc && authenticatingSourceId === authSrc.id);
              const state = resolveDiscoveredPluginState(item, installedByID, installedLoaded);
              return (
                <DiscoverPluginRow
                  key={key}
                  item={item}
                  isInstalled={state.installed}
                  isUpdatable={state.updatable}
                  currentVersion={state.currentVersion}
                  isInstalling={installingDiscover.has(key) || installingIDSet.has(item.id)}
                  needsSignIn={needsSignIn}
                  isSigningIn={isSigningIn}
                  updateBusy={updateBusy}
                  installError={discoverInstallErrors.get(key)}
                  onInstall={onInstall}
                />
              );
            })}
          </div>
          <DiscoverFootNote discoverData={discoverData} refreshing={viewState.isRefreshing} />
        </>
      )}
    </>
  );
}
