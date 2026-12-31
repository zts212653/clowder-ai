import { AlertCircle, Plus, Upload, WifiOff, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { LocalePref, UIStyle } from "../../lib/api";
import { selectAppearance, useAppearance, useThemePackages } from "../../lib/appearance";
import {
  getBackendConnectionState,
  retryBackendConnection,
  subscribeBackendConnection,
} from "../../lib/backendConnection";
import {
  loadBrowserLocalFontsOnDemand,
  loadFontCatalog,
  type FontCatalogSnapshot,
} from "../../lib/fontCatalog";
import {
  defaultFonts,
  fontMax,
  fontMin,
  getFonts,
  hasCustomFontPrefs,
  setFonts,
  subscribeFonts,
  type FontPrefs,
} from "../../lib/fontPrefs";
import { useI18n } from "../../lib/i18n";
import type { NewTopicButtonPosition } from "../../lib/newTopicPrefs";
import type { ThemePref } from "../../lib/settingsTypes";
import { WallpaperSettings } from "./WallpaperSettings";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { FontFamilyPicker } from "./FontFamilyPicker";

import type { ThemeAction } from "../../lib/themeEditor";
import { getActivePlugins } from "../../lib/activePlugins";
import { relayClient } from "../../lib/relayClient";
import { StyleCard, type ThemeCardActions } from "./StyleCard";
import "./ThemeActions.css";

const ThemeEditor = lazy(() => import("./ThemeEditor"));

export interface AppearanceSectionProps {
  themePref: ThemePref;
  uiStyle: UIStyle;
  newTopicButtonPosition: NewTopicButtonPosition;
  switchingStyle: boolean;
  uiStyleError: {
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null;
  onChangeTheme: (pref: ThemePref) => void;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onDismissUIStyleError: () => void;
}

interface StyleLookGridProps {
  management: ReturnType<typeof useThemeManagement>;
  uiStyle: UIStyle;
  isNewTopicBottom: boolean;
  switchingStyle: boolean;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
}

function useThemeManagement() {
  const { L } = useI18n();
  const [canManage, setCanManage] = useState(false);
  const [editing, setEditing] = useState<ThemeAction>();
  const [notice, setNotice] = useState<{ text: string; id?: string; error?: boolean }>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (relayClient.isRemoteMode()) return;
    const ctl = new AbortController();
    void fetch("/api/v1/themes/capabilities", { signal: ctl.signal, mode: "same-origin", redirect: "error" })
      .then((res) => (res.ok ? res.json() : null))
      .then((v) => {
        if (!ctl.signal.aborted) setCanManage(v?.editor === 1);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, []);
  const open = (action: ThemeAction, trigger: HTMLButtonElement | null) => {
    // Some browsers do not focus a pointer-clicked button or a file chooser's launcher.
    trigger?.focus({ preventScroll: true });
    setNotice(undefined);
    setEditing(action);
  };
  async function download(id: string) {
    try {
      const { downloadTheme } = await import("../../lib/themeEditor");
      if (await downloadTheme(id))
        setNotice({ text: L("已请求下载 ZIP，不含个人壁纸。", "ZIP download requested. Personal wallpaper is excluded.") });
    } catch (error) {
      setNotice({ text: String(error), error: true });
    }
  }
  const manage: ThemeCardActions | undefined = canManage ? { open, download } : undefined;
  return { manage, editing, setEditing, notice, setNotice, input, open };
}

function ThemeActions({ management, uiStyle }: { management: ReturnType<typeof useThemeManagement>; uiStyle: UIStyle }) {
  const { L } = useI18n();
  const themes = useThemePackages();
  const importButton = useRef<HTMLButtonElement>(null);
  const { active } = useAppearance();
  const { notice, input, open } = management;
  return (
    <>
      {notice && (
        <span className="theme-notice" role={notice.error ? "alert" : "status"}>
          {notice.text}
          {notice.id && active?.id !== notice.id && themes.some((p) => p.id === notice.id) && (
            <button type="button" className="btn btn-sm ghost" onClick={() => void selectAppearance(notice.id)}>
              {L("立即应用", "Apply now")}
            </button>
          )}
        </span>
      )}
      <input
        ref={input}
        type="file"
        hidden
        accept=".zip,application/zip"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) open({ kind: "import", file }, importButton.current);
        }}
      />
      <button type="button" className="btn btn-sm ghost" ref={importButton} onClick={() => input.current?.click()}>
        <Upload size={14} />
        {L("导入 ZIP", "Import ZIP")}
      </button>
      <button
        type="button"
        className="btn btn-sm ghost"
        onClick={(e) => open({ kind: "new", template: true, id: uiStyle }, e.currentTarget)}
      >
        <Plus size={14} />
        {L("新建主题", "New theme")}
      </button>
    </>
  );
}

function StyleLookGrid({
  management,
  uiStyle,
  isNewTopicBottom,
  switchingStyle,
  onSelectUIStyle,
}: StyleLookGridProps) {
  const { t, L } = useI18n();
  const themes = useThemePackages();
  const { manage, editing, setEditing, setNotice } = management;
  const { active, pending, failed, unavailable } = useAppearance();
  return (
    <>
      {editing && (
        <Suspense fallback={<span role="status">{L("加载编辑器…", "Loading editor…")}</span>}>
          <ThemeEditor
            action={editing}
            onCancel={() => setEditing(undefined)}
            onSaved={(id, name, apply, warning) => {
              setEditing(undefined);
              setNotice({ text: warning || L(`${name} 已保存`, `${name} saved`), id, error: !!warning });
              if (apply && getActivePlugins().some((p) => p.id === id && p.theme?.apiVersion === 1))
                void selectAppearance(id);
            }}
          />
        </Suspense>
      )}
      <div className="general-look-grid">
        {(["catcafe", "minimal"] as const).map(style => (
          <StyleCard
            key={style}
            manage={manage}
            style={style}
            active={!active && uiStyle === style}
            disabled={switchingStyle}
            isNewTopicBottom={isNewTopicBottom}
            title={t(`general.style.${style}.title`)}
            name={t(`general.style.${style}.name`)}
            sub={t(`general.style.${style}.sub`)}
            onSelect={() => void onSelectUIStyle(style)}
          />
        ))}
        {themes.map((p) => (
          <StyleCard
            manage={manage}
            key={p.id}
            plugin={p}
            active={active?.id === p.id}
            disabled={switchingStyle || pending === p.id}
            isNewTopicBottom={isNewTopicBottom}
            title={p.description || p.name}
            name={p.name}
            sub={
              pending === p.id
                ? t("general.style.switching")
                : p.sourceType === "theme-editor"
                  ? L("自建 · 仅本机", "Custom · This device")
                  : L("主题包 · 只读", "Theme · Read only")
            }
            onSelect={() => void selectAppearance(p.id)}
          />
        ))}
        {unavailable && !failed && (
          <div role="status" className="general-style-feedback">
            {L(
              `当前版本暂时无法使用 ${unavailable.name}。已保留你的选择，恢复支持后会自动切回。`,
              `${unavailable.name} is unavailable in this version. Your saved theme will return when supported.`,
            )}
          </div>
        )}
        {failed && (
          <div role="alert" className="general-style-feedback">
            {unavailable
              ? L(
                  `${failed} 暂时加载失败。已保留你的选择，点主题卡可重试。`,
                  `Could not load ${failed}. Your choice is saved. Select the theme to retry.`,
                )
              : L(
                  `${failed} 加载失败，请在插件中检查主题包。`,
                  `Could not load ${failed}. Check the theme in Plugins.`,
                )}
          </div>
        )}
      </div>
    </>
  );
}

function ThemeModeRow({ themePref, onChangeTheme }: { themePref: ThemePref; onChangeTheme: (pref: ThemePref) => void }) {
  const { t } = useI18n();
  return (
    <div className="inset-group">
      <div className="general-inset-row">
        <span className="general-row-title">{t("general.theme.label")}</span>
        <div className="seg" role="group" aria-label={t("general.theme.groupLabel")}>
          {(["light", "dark", "system"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`seg-btn${themePref === mode ? " is-active" : ""}`}
              aria-pressed={themePref === mode}
              onClick={() => onChangeTheme(mode)}
            >
              {t(`general.theme.${mode}`)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

interface StyleErrorBannerProps {
  uiStyleError: NonNullable<AppearanceSectionProps["uiStyleError"]>;
  reconnectedSinceErr: boolean;
  switchingStyle: boolean;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
  onDismiss: () => void;
}

function StyleErrorBanner({
  uiStyleError,
  reconnectedSinceErr,
  switchingStyle,
  onSelectLocale,
  onSelectUIStyle,
  onDismiss,
}: StyleErrorBannerProps) {
  const { t } = useI18n();
  return (
    <div className="general-style-feedback" role="alert" aria-live="assertive">
      <AlertCircle size={13} aria-hidden="true" className="general-style-feedback-icon" />
      <span className="general-style-feedback-text">
        {uiStyleError.message}
        {reconnectedSinceErr ? t("general.style.reconnectedHint") : ""}
      </span>
      <div className="general-style-feedback-actions">
        {(uiStyleError.retryStyle || uiStyleError.retryLocale) && (
          <button
            type="button"
            className="general-style-feedback-btn"
            disabled={switchingStyle}
            onClick={() => {
              if (uiStyleError.retryLocale) {
                void onSelectLocale(uiStyleError.retryLocale);
              } else if (uiStyleError.retryStyle) {
                void onSelectUIStyle(uiStyleError.retryStyle);
              }
            }}
          >
            <RefreshSpinner active={switchingStyle} size={11} />
            <span>{switchingStyle ? t("general.style.switching") : t("general.style.retry")}</span>
          </button>
        )}
        <button
          type="button"
          className="general-style-feedback-close"
          aria-label={t("general.style.dismissError")}
          onClick={onDismiss}
        >
          <X size={12} />
        </button>
      </div>
    </div>
  );
}

function NewTopicPositionRow({
  position,
  onChange,
}: {
  position: NewTopicButtonPosition;
  onChange: (pos: NewTopicButtonPosition) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="general-inset-row">
      <div className="general-row-copy">
        <div className="general-row-inline">
          <span className="general-row-title">{L("「新话题」按钮位置", "“New Topic” button position")}</span>
        </div>
      </div>
      <div className="general-row-ctrl">
        <div className="seg" role="group" aria-label={L("新话题按钮位置", "New Topic button position")}>
          <button
            type="button"
            className={`seg-btn${position === "top" ? " is-active" : ""}`}
            aria-pressed={position === "top"}
            onClick={() => onChange("top")}
          >
            <span>{L("左上角", "Top-left")}</span>
          </button>
          <button
            type="button"
            className={`seg-btn${position === "bottom" ? " is-active" : ""}`}
            aria-pressed={position === "bottom"}
            onClick={() => onChange("bottom")}
          >
            <span>{L("左下角", "Bottom-left")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function AppearanceSectionHeader({
  backendConn,
  fontsChanged,
  familyChanged,
  children,
}: {
  backendConn: ReturnType<typeof getBackendConnectionState>;
  fontsChanged: boolean;
  familyChanged: boolean;
  children?: ReactNode;
}) {
  const { t, L } = useI18n();
  return (
    <div className="sec-head">
      <span>{L("外观与显示", "Appearance & Display")}</span>
      <span className="sec-head-note">{L("仅当前设备生效", "This device only")}</span>
      {backendConn.status !== "connected" && (
        <span
          className={`general-conn-chip${backendConn.status === "disconnected" ? " is-offline" : ""}`}
          role="status"
          aria-live="polite"
        >
          <WifiOff size={11} aria-hidden="true" />
          <span>
            {backendConn.status === "reconnecting"
              ? t("general.appearance.connReconnecting")
              : t("general.appearance.connLost")}
          </span>
          {backendConn.status === "disconnected" && (
            <button
              type="button"
              className="general-conn-retry"
              disabled={backendConn.checking}
              onClick={() => void retryBackendConnection()}
            >
              {t("general.appearance.connRetry")}
            </button>
          )}
        </span>
      )}
      <span className="sec-head-actions">
        {fontsChanged && (
          <button type="button" className="btn btn-sm ghost" onClick={() => setFonts(defaultFonts)}>
            {familyChanged
              ? L("恢复默认字体与字号", "Reset fonts & sizes")
              : L("恢复默认字号", "Reset font sizes")}
          </button>
        )}
        {children}
      </span>
    </div>
  );
}

export function AppearanceSection({
  themePref,
  uiStyle,
  newTopicButtonPosition,
  switchingStyle,
  uiStyleError,
  onChangeTheme,
  onSelectUIStyle,
  onSelectLocale,
  onChangeNewTopicButtonPosition,
  onDismissUIStyleError,
}: AppearanceSectionProps) {
  const management = useThemeManagement();
  const fonts = useSyncExternalStore(subscribeFonts, getFonts, getFonts);
  const fontsChanged = hasCustomFontPrefs(fonts);
  const familyChanged = Boolean(fonts.bodyFamily || fonts.codeFamily);

  const backendConn = useSyncExternalStore(
    subscribeBackendConnection,
    getBackendConnectionState,
    getBackendConnectionState,
  );
  const recoveredSeqRef = useRef(backendConn.recoveredSeq);
  recoveredSeqRef.current = backendConn.recoveredSeq;

  const [errAtRecoveredSeq, setErrAtRecoveredSeq] = useState<number | null>(null);
  useEffect(() => {
    setErrAtRecoveredSeq(uiStyleError ? recoveredSeqRef.current : null);
  }, [uiStyleError]);

  const reconnectedSinceErr =
    Boolean(uiStyleError) &&
    backendConn.status === "connected" &&
    errAtRecoveredSeq !== null &&
    backendConn.recoveredSeq > errAtRecoveredSeq;

  return (
    <>
      <AppearanceSectionHeader
        backendConn={backendConn}
        fontsChanged={fontsChanged}
        familyChanged={familyChanged}
      >
        {management.manage && <ThemeActions management={management} uiStyle={uiStyle} />}
      </AppearanceSectionHeader>

      <StyleLookGrid
        management={management}
        uiStyle={uiStyle}
        isNewTopicBottom={newTopicButtonPosition === "bottom"}
        switchingStyle={switchingStyle}
        onSelectUIStyle={onSelectUIStyle}
      />

      {uiStyleError && (
        <StyleErrorBanner
          uiStyleError={uiStyleError}
          reconnectedSinceErr={reconnectedSinceErr}
          switchingStyle={switchingStyle}
          onSelectLocale={onSelectLocale}
          onSelectUIStyle={onSelectUIStyle}
          onDismiss={onDismissUIStyleError}
        />
      )}

      <ThemeModeRow themePref={themePref} onChangeTheme={onChangeTheme} />
      <WallpaperSettings />
      <div className="inset-group">
        <FontSettingsGroup fonts={fonts} />
        <div className="inset-div" />
        <NewTopicPositionRow position={newTopicButtonPosition} onChange={onChangeNewTopicButtonPosition} />
      </div>
    </>
  );
}

interface FontRowSpec {
  field: "ui" | "content";
  title: string;
  hint: string;
  min: number;
  max: number;
  defaultVal: number;
}

function FontSliderRow({
  row,
  value,
  onChange,
}: {
  row: FontRowSpec;
  value: number;
  onChange: (next: number) => void;
}) {
  const pct = ((value - row.min) / (row.max - row.min)) * 100;
  const ticks: number[] = [];
  for (let v = row.min; v <= row.max; v += 1) ticks.push(v);

  return (
    <div className="general-inset-row">
      <div className="general-row-copy">
        <div className="general-row-inline">
          <span className="general-row-title">{row.title}</span>
          <span className="general-row-hint">{row.hint}</span>
        </div>
      </div>
      <div className="font-slider-ctrl">
        <div className="font-step-track">
          <div className="font-step-bg" />
          <div className="font-step-fill" style={{ width: `${pct}%` }} />
          <div className="font-step-ticks" aria-hidden="true">
            {ticks.map((v) => (
              <span key={v} className={`font-step-tick${v === row.defaultVal ? " is-default" : ""}`} />
            ))}
          </div>
          <input
            type="range"
            className="font-step-range"
            min={row.min}
            max={row.max}
            step={1}
            value={value}
            aria-label={row.title}
            aria-valuetext={`${value} px`}
            onChange={(e) => onChange(Number(e.target.value))}
          />
        </div>
        <span className="font-val-pill">{value} px</span>
      </div>
    </div>
  );
}

function FontSettingsGroup({ fonts }: { fonts: FontPrefs }) {
  const { L } = useI18n();
  const [catalog, setCatalog] = useState<FontCatalogSnapshot | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [localFontsNotice, setLocalFontsNotice] = useState<string | null>(null);

  const runCatalogLoad = useCallback(
    (task: () => Promise<FontCatalogSnapshot>, onError?: () => void) => {
      if (loadingCatalog) return;
      setLoadingCatalog(true);
      setLocalFontsNotice(null);
      void task()
        .then((snap) => setCatalog(snap))
        .catch(() => onError?.())
        .finally(() => setLoadingCatalog(false));
    },
    [loadingCatalog],
  );

  const ensureCatalog = useCallback(() => {
    if (!catalog) runCatalogLoad(() => loadFontCatalog());
  }, [catalog, runCatalogLoad]);

  const refreshCatalog = useCallback(() => {
    runCatalogLoad(() => loadFontCatalog({ refresh: true }));
  }, [runCatalogLoad]);

  const handleLoadBrowserLocalFonts = useCallback(() => {
    runCatalogLoad(loadBrowserLocalFontsOnDemand, () => {
      setLocalFontsNotice(
        L(
          "未获得本机字体权限，可继续使用常用列表或直接输入字体名",
          "Local font access was declined — use the common list or type any font name",
        ),
      );
    });
  }, [runCatalogLoad, L]);

  const rows: FontRowSpec[] = [
    {
      field: "ui",
      title: L("界面字号", "Interface size"),
      hint: L("侧栏、菜单与按钮", "Sidebar, menus & controls"),
      min: fontMin,
      max: fontMax.ui,
      defaultVal: defaultFonts.ui,
    },
    {
      field: "content",
      title: L("内容字号", "Content size"),
      hint: L("消息正文与代码块", "Message body & code"),
      min: fontMin,
      max: fontMax.content,
      defaultVal: defaultFonts.content,
    },
  ];

  return (
    <>
      {rows.map((row, idx) => (
        <div key={row.field}>
          {idx > 0 && <div className="inset-div" />}
          <FontSliderRow
            row={row}
            value={fonts[row.field]}
            onChange={(next) => setFonts({ ...fonts, [row.field]: next })}
          />
        </div>
      ))}
      <div className="inset-div" />
      <FontFamilyPicker
        mode="body"
        value={fonts.bodyFamily}
        title={L("界面与正文字体", "Interface & body font")}
        hint={L("界面文字、消息正文与图表", "UI text, messages & diagrams")}
        catalog={catalog}
        loading={loadingCatalog}
        localFontsNotice={localFontsNotice}
        onEnsureCatalog={ensureCatalog}
        onRefreshCatalog={refreshCatalog}
        onLoadBrowserLocalFonts={handleLoadBrowserLocalFonts}
        onChange={(bodyFamily) => setFonts({ ...fonts, bodyFamily })}
      />
      <div className="inset-div" />
      <FontFamilyPicker
        mode="code"
        value={fonts.codeFamily}
        title={L("代码与终端字体", "Code & terminal font")}
        hint={L("代码块、路径与交互终端", "Code blocks, paths & terminal")}
        catalog={catalog}
        loading={loadingCatalog}
        localFontsNotice={localFontsNotice}
        onEnsureCatalog={ensureCatalog}
        onRefreshCatalog={refreshCatalog}
        onLoadBrowserLocalFonts={handleLoadBrowserLocalFonts}
        onChange={(codeFamily) => setFonts({ ...fonts, codeFamily })}
      />
    </>
  );
}
