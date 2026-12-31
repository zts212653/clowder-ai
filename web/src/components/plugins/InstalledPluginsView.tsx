import { AlertTriangle, ArrowUp, ChevronRight, Compass, ExternalLink, LogIn, Puzzle, SlidersHorizontal, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PluginInfo, PluginUpdateCheckItem } from "../../lib/api";
import { supportsDesktopPluginAuth } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import {
  filterInstalledPlugins,
  formatPluginKindLabel,
  installedPluginOrigin,
  type PluginOriginFilter,
} from "../../lib/pluginFilter";
import { needsPluginReinstall } from "../../lib/pluginUpdates";
import { findCatCafePreset, useUIStyle } from "../../lib/uiStyle";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { RelayAssetImg } from "../../ui/RelayImage";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { compactSourceLabel, PluginIcon, repoWebURL } from "./PluginIcon";

export interface InstalledPluginsViewProps {
  plugins: PluginInfo[];
  pluginsDir: string;
  loading: boolean;
  expandedId: string | null;
  initialPluginId?: string;
  targetSwitchRef: RefObject<HTMLButtonElement | null>;
  updates: Record<string, PluginUpdateCheckItem>;
  updateBusy: boolean;
  checking: boolean;
  updatingId: string | null;
  togglingId: string | null;
  removingId: string | null;
  authenticatingSourceId: string | null;
  resetFilterTick: number;
  onToggleExpand: (id: string | null) => void;
  onOpenSettings: (id: string) => void;
  onGoDiscover: () => void;
  onUpdate: (id: string) => void;
  onToggle: (p: PluginInfo) => void;
  onRefreshOne: (id: string) => void;
  onAuthenticateUpdate: (id: string, item: PluginUpdateCheckItem) => void;
  onReinstall: (p: PluginInfo) => void;
  onRemove: (p: PluginInfo) => void;
}

interface InstalledPluginDetailProps {
  plugin: PluginInfo;
  upd?: PluginUpdateCheckItem;
  isBusy: boolean;
  checking: boolean;
  removing: boolean;
  authenticatingSourceId?: string | null;
  flat?: boolean;
  onRefreshOne: (id: string) => void;
  onAuthenticateUpdate?: (id: string, item: PluginUpdateCheckItem) => void;
  onReinstall: (p: PluginInfo) => void;
  onRemove: (p: PluginInfo) => void;
}

function InstalledPluginMetaGrid({ plugin: p }: { plugin: PluginInfo }) {
  const { L, resolvedLocale } = useI18n();
  const { uiStyle, presets } = useUIStyle();
  const origin = installedPluginOrigin(p);
  const catPreset = findCatCafePreset(presets, p.id);
  const webHref = repoWebURL(p);

  return (
    <div className="plg-kv-grid">
      <span className="plg-kv-k">{L("标识", "ID")}</span>
      <span className="plg-kv-v is-mono">
        {p.id} · {formatPluginKindLabel(p.kind)} ·{" "}
        {origin === "official"
          ? L("官方", "Official")
          : origin === "community"
            ? L("社区", "Community")
            : L("本机", "Local")}
      </span>

      <span className="plg-kv-k">{L("来源", "Source")}</span>
      <span className="plg-kv-v is-mono">
        {webHref ? (
          <a className="plg-repo-link" href={webHref} target="_blank" rel="noreferrer">
            <span>{compactSourceLabel(p, resolvedLocale)}</span>
            <ExternalLink size={10} />
          </a>
        ) : (
          compactSourceLabel(p, resolvedLocale)
        )}
      </span>

      {p.capabilities && p.capabilities.length > 0 && (
        <>
          <span className="plg-kv-k">{L("注入能力", "Capabilities")}</span>
          <div className="plg-cap-list">
            {p.capabilities.map((cap) => (
              <span key={cap} className="plg-cap-pill">{cap}</span>
            ))}
            {p.hasHook && (
              <span
                className="plg-cap-pill"
                title={L(
                  `可执行 Hook：${(p.hookActions ?? []).join(", ")}`,
                  `Executable hooks: ${(p.hookActions ?? []).join(", ")}`,
                )}
              >
                {L("Hook 脚本", "Hook script")}
              </span>
            )}
          </div>
        </>
      )}

      {uiStyle === "catcafe" && (p.avatarUrl || catPreset) && (
        <>
          <span className="plg-kv-k">{L("猫咖角色", "Cat Cafe persona")}</span>
          <div>
            <span className="plg-cat-chip">
              {(p.avatarUrl || catPreset?.avatar) && (
                <RelayAssetImg src={p.avatarUrl || catPreset?.avatar} alt="" width={18} height={18} draggable={false} />
              )}
              <span>
                {catPreset
                  ? `${catPreset.nickname}${catPreset.breed ? ` · ${catPreset.breed}` : ""}`
                  : p.name}
              </span>
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export function InstalledPluginDetail({
  plugin: p,
  upd,
  isBusy,
  checking,
  removing,
  authenticatingSourceId,
  flat,
  onRefreshOne,
  onAuthenticateUpdate,
  onReinstall,
  onRemove,
}: InstalledPluginDetailProps) {
  const { L } = useI18n();
  const canInlineAuth = Boolean(
    upd?.authRequired &&
      upd.authSourceId &&
      upd.canBrowserAuth &&
      supportsDesktopPluginAuth() &&
      onAuthenticateUpdate,
  );
  const authBusy = Boolean(authenticatingSourceId);
  const authThisSource = Boolean(upd?.authSourceId && authenticatingSourceId === upd.authSourceId);
  return (
    <div className={flat ? "plg-expand is-flat" : "plg-expand"}>
      <InstalledPluginMetaGrid plugin={p} />

      {p.error && (
        <div className="plg-err-line">
          <AlertTriangle size={12} />
          <span>{p.error}</span>
        </div>
      )}
      {(!p.source || p.sourceType === "archive") && !p.supersededByBuiltin && (
        <div className="plg-err-line">
          {p.source
            ? L("压缩包无法自动检查更新", "Archives cannot be checked automatically")
            : L("未登记来源，无法自动检查更新", "No source registered for automatic checks")}
        </div>
      )}
      {upd?.error && !p.supersededByBuiltin && (
        <div className="plg-err-line">
          <AlertTriangle size={12} />
          <span>
            {upd.error}
            {upd.authRequired && !canInlineAuth
              ? L("（请在猫咖桌面端登录，或本机配置 Git 凭据）", " (Sign in via Clowder Desktop or configure local Git credentials)")
              : ""}
          </span>
          {canInlineAuth && upd && onAuthenticateUpdate && (
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={isBusy || authBusy}
              onClick={() => onAuthenticateUpdate(p.id, upd)}
            >
              <LogIn size={12} />
              <span>
                {authThisSource
                  ? L("登录中…", "Signing in…")
                  : upd.authLabel || L("重新登录", "Sign in")}
              </span>
            </button>
          )}
        </div>
      )}

      <div className="plg-exp-foot">
        <span className="plg-dir-mono" title={p.dir}>{p.dir}</span>
        <div className="plg-exp-actions">
          {!p.supersededByBuiltin && (p.source && (p.sourceType === "local" || p.sourceType === "git") ? (
            <button type="button" className="btn ghost btn-sm" disabled={isBusy} onClick={() => onRefreshOne(p.id)}>
              <RefreshSpinner active={checking} size={12} />
              <span>{checking ? L("检查中…", "Checking…") : L("检查更新", "Check updates")}</span>
            </button>
          ) : (
            <button type="button" className="btn ghost btn-sm" disabled={isBusy} onClick={() => onReinstall(p)}>
              {p.source ? L("重新安装", "Reinstall") : L("添加来源", "Add source")}
            </button>
          ))}
          <button
            type="button"
            className="btn ghost btn-sm plg-danger-btn"
            disabled={isBusy}
            onClick={() => onRemove(p)}
          >
            <Trash2 size={12} />
            <span>{removing ? L("卸载中…", "Removing…") : p.supersededByBuiltin ? L("卸载旧插件", "Remove legacy") : L("卸载", "Remove")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface InstalledPluginRowProps {
  plugin: PluginInfo;
  isOpen: boolean;
  upd?: PluginUpdateCheckItem;
  isBusy: boolean;
  checking: boolean;
  updating: boolean;
  removing: boolean;
  authenticatingSourceId: string | null;
  switchRef?: RefObject<HTMLButtonElement | null>;
  onToggleExpand: () => void;
  onOpenSettings: () => void;
  onUpdate: (id: string) => void;
  onToggle: (p: PluginInfo) => void;
  onRefreshOne: (id: string) => void;
  onAuthenticateUpdate: (id: string, item: PluginUpdateCheckItem) => void;
  onReinstall: (p: PluginInfo) => void;
  onRemove: (p: PluginInfo) => void;
}

function InstalledPluginRow({
  plugin: p,
  isOpen,
  upd,
  isBusy,
  checking,
  updating,
  removing,
  authenticatingSourceId,
  switchRef,
  onToggleExpand,
  onOpenSettings,
  onUpdate,
  onToggle,
  onRefreshOne,
  onAuthenticateUpdate,
  onReinstall,
  onRemove,
}: InstalledPluginRowProps) {
  const { L } = useI18n();
  const hasSettings = (p.settings?.length ?? 0) > 0;
  const needsConfig = hasSettings && (p.settingsConfigured === false || (p.settingsMissing?.length ?? 0) > 0);
  const handleRowActivate = hasSettings ? onOpenSettings : onToggleExpand;
  return (
    <div id={`plugin-row-${p.id}`} className="plg-row-wrap">
      <div
        className={`plg-row${!p.enabled ? " is-disabled" : ""}${!hasSettings && isOpen ? " is-open" : ""}`}
        role="button"
        tabIndex={0}
        aria-expanded={hasSettings ? undefined : isOpen}
        onClick={handleRowActivate}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleRowActivate();
          }
        }}
      >
        <PluginIcon plugin={p} />

        <div className="plg-main">
          <div className="plg-title-line">
            <span className="plg-name">{p.name}</span>
            <span className="plg-ver">v{p.version}</span>
            {p.supersededByBuiltin && <span className="plg-tag is-accent">{L("已内置", "Built-in")}</span>}
            {needsConfig && <span className="plg-tag is-warn">{L("待配置", "Setup needed")}</span>}
            {!p.supersededByBuiltin && upd?.error && <span className="plg-tag is-err">{L("失败", "Failed")}</span>}
            {!p.supersededByBuiltin && needsPluginReinstall(upd) && <span className="plg-tag">{L("需重装", "Reinstall")}</span>}
            {p.status === "error" && <span className="plg-tag is-err">{L("加载异常", "Load error")}</span>}
            {!p.supersededByBuiltin && upd?.updateAvailable && (
              <span className="plg-tag is-accent">
                {upd.changeType === "content" ? L("内容更新", "Content update") : `→ v${upd.latestVersion}`}
              </span>
            )}
          </div>
          <div className="plg-desc">
            {p.supersededByBuiltin
              ? L("已升级为猫咖原生内置支持，旧插件已自动停用，可安全卸载。", "Now natively built into Clowder; legacy plugin disabled and safe to remove.")
              : p.error
                ? p.error
                : p.description || `${formatPluginKindLabel(p.kind)} · ${p.id}`}
          </div>
        </div>

        <div
          className="plg-actions"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {p.supersededByBuiltin ? (
            <button type="button" className="btn ghost btn-sm plg-danger-btn" disabled={isBusy} onClick={() => onRemove(p)}>
              <Trash2 size={12} />
              <span>{removing ? L("卸载中…", "Removing…") : L("卸载旧插件", "Remove legacy")}</span>
            </button>
          ) : (
            <>
              {upd?.updateAvailable && (
                <button type="button" className="btn primary btn-sm" disabled={isBusy} onClick={() => onUpdate(p.id)}>
                  <ArrowUp size={13} />
                  <span>{updating ? L("更新中…", "Updating…") : L("更新", "Update")}</span>
                </button>
              )}
              {hasSettings && (
                <button
                  type="button"
                  className="icon-btn"
                  title={L("配置", "Configure")}
                  aria-label={L(`配置 ${p.name}`, `Configure ${p.name}`)}
                  onClick={onOpenSettings}
                >
                  <SlidersHorizontal size={14} />
                </button>
              )}
              <button
                type="button"
                className={`toggle-switch plg-switch${p.enabled ? " is-on" : ""}`}
                ref={switchRef}
                role="switch"
                aria-checked={p.enabled}
                aria-label={
                  p.enabled ? L(`禁用 ${p.name}`, `Disable ${p.name}`) : L(`启用 ${p.name}`, `Enable ${p.name}`)
                }
                disabled={isBusy}
                onClick={() => onToggle(p)}
              >
              </button>
            </>
          )}
          <span className={`plg-chev${!hasSettings && isOpen ? " is-open" : ""}`} aria-hidden="true">
            <ChevronRight size={14} />
          </span>
        </div>
      </div>

      {!hasSettings && isOpen && (
        <InstalledPluginDetail
          plugin={p}
          upd={upd}
          isBusy={isBusy}
          checking={checking}
          removing={removing}
          authenticatingSourceId={authenticatingSourceId}
          onRefreshOne={onRefreshOne}
          onAuthenticateUpdate={onAuthenticateUpdate}
          onReinstall={onReinstall}
          onRemove={onRemove}
        />
      )}
    </div>
  );
}

function InstalledFilterBar({
  kindChips,
  installedKind,
  setInstalledKind,
  installedOrigin,
  setInstalledOrigin,
  originOptions,
}: {
  kindChips: Array<{ kind: string; label: string; count: number }>;
  installedKind: string;
  setInstalledKind: (k: string) => void;
  installedOrigin: PluginOriginFilter;
  setInstalledOrigin: (o: PluginOriginFilter) => void;
  originOptions: SelectOption<PluginOriginFilter>[];
}) {
  const { L } = useI18n();
  return (
    <div className="plg-filter-bar" aria-label={L("插件筛选", "Filter plugins")}>
      <div className="plg-kind-strip" role="group" aria-label={L("按类型筛选", "Filter by kind")}>
        {kindChips.map((chip) => (
          <button
            key={chip.kind || "__all__"}
            type="button"
            className={`plg-chip${installedKind === chip.kind ? " is-on" : ""}`}
            aria-pressed={installedKind === chip.kind}
            onClick={() => setInstalledKind(chip.kind)}
          >
            <span>{chip.label}</span>
            <span className="plg-chip-cnt">{chip.count}</span>
          </button>
        ))}
      </div>
      <div className="plg-filter-right">
        <SelectField
          variant="filter"
          align="right"
          defaultValue="all"
          ariaLabel={L("按来源筛选", "Filter by source")}
          value={installedOrigin}
          options={originOptions}
          onChange={setInstalledOrigin}
        />
      </div>
    </div>
  );
}

function InstalledEmptyState({ onGoDiscover }: { onGoDiscover: () => void }) {
  const { L } = useI18n();
  return (
    <div className="plg-empty">
      <Puzzle size={22} />
      <div className="plg-empty-title">{L("尚未安装外部插件", "No plugins installed yet")}</div>
      <div className="plg-empty-sub">
        {L(
          "点右上角「添加」粘贴 Git 仓库，或切到「发现」浏览带",
          "Click Add to install from a Git repository, or switch to Discover to browse official and community repos tagged",
        )}{" "}
        <code>clowder-plugin</code>
        {L(" 标签的官方与社区插件。", ".")}
      </div>
      <button type="button" className="btn ghost btn-sm plg-empty-cta" onClick={onGoDiscover}>
        <Compass size={12} />
        <span>{L("浏览发现页", "Browse Discover")}</span>
      </button>
    </div>
  );
}

export function InstalledPluginsView({
  plugins, pluginsDir, loading, expandedId, initialPluginId, targetSwitchRef,
  updates, updateBusy, checking, updatingId, togglingId, removingId, authenticatingSourceId, resetFilterTick,
  onToggleExpand, onOpenSettings, onGoDiscover, onUpdate, onToggle, onRefreshOne, onAuthenticateUpdate, onReinstall, onRemove,
}: InstalledPluginsViewProps) {
  const { L } = useI18n();
  const [installedKind, setInstalledKind] = useState("");
  const [installedOrigin, setInstalledOrigin] = useState<PluginOriginFilter>("all");
  const lastResetRef = useRef(resetFilterTick);

  useEffect(() => {
    if (resetFilterTick === lastResetRef.current) return;
    lastResetRef.current = resetFilterTick;
    setInstalledKind("");
    setInstalledOrigin("all");
  }, [resetFilterTick]);

  const installedOriginOptions = useMemo<SelectOption<PluginOriginFilter>[]>(
    () => [
      { value: "all", label: L("全部来源", "All sources") },
      { value: "official", label: L("官方", "Official") },
      { value: "community", label: L("社区", "Community") },
      { value: "local", label: L("本机", "Local") },
    ],
    [L],
  );

  const installedFiltered = useMemo(
    () => filterInstalledPlugins(plugins, { kind: installedKind, origin: installedOrigin }),
    [plugins, installedKind, installedOrigin],
  );

  const hasActiveFilter = installedKind !== "" || installedOrigin !== "all";

  return (
    <>
      {plugins.length > 0 && (
        <InstalledFilterBar
          kindChips={installedFiltered.kindChips}
          installedKind={installedKind}
          setInstalledKind={setInstalledKind}
          installedOrigin={installedOrigin}
          setInstalledOrigin={setInstalledOrigin}
          originOptions={installedOriginOptions}
        />
      )}

      {loading ? (
        <div className="plg-empty">{L("加载中…", "Loading…")}</div>
      ) : plugins.length === 0 ? (
        <InstalledEmptyState onGoDiscover={onGoDiscover} />
      ) : installedFiltered.items.length === 0 ? (
        <div className="plg-empty is-compact">
          <div className="plg-empty-title">{L("没有符合条件的插件", "No matching plugins")}</div>
          {hasActiveFilter && (
            <button
              type="button"
              className="btn ghost btn-sm plg-empty-cta"
              onClick={() => { setInstalledKind(""); setInstalledOrigin("all"); }}
            >
              {L("显示全部", "Show all")}
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="plg-list">
            {installedFiltered.items.map((p) => (
              <InstalledPluginRow
                key={p.id} plugin={p} isOpen={expandedId === p.id} upd={updates[p.id]}
                isBusy={updateBusy || togglingId === p.id || removingId === p.id}
                checking={checking} updating={updatingId === p.id} removing={removingId === p.id}
                authenticatingSourceId={authenticatingSourceId}
                switchRef={p.id === initialPluginId ? targetSwitchRef : undefined}
                onToggleExpand={() => onToggleExpand(expandedId === p.id ? null : p.id)}
                onOpenSettings={() => onOpenSettings(p.id)}
                onUpdate={onUpdate} onToggle={onToggle} onRefreshOne={onRefreshOne}
                onAuthenticateUpdate={onAuthenticateUpdate}
                onReinstall={onReinstall} onRemove={onRemove}
              />
            ))}
          </div>
          <div className="plg-foot-note">
            <span>{L("点击任意插件查看来源、注入能力与本地目录", "Click any plugin to view source, capabilities, and local path")}</span>
            {pluginsDir && <span className="plg-dir-mono" title={pluginsDir}>{pluginsDir}</span>}
          </div>
        </>
      )}
    </>
  );
}
