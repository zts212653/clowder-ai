import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Agent, Locale, LocalePref, Topic, UpdateChannel } from "../../lib/api";
import {
  applyAppUpdate,
  checkForAppUpdate,
  getAppUpdateState,
  isPrereleaseVersion,
  openChangelogModal,
  openUpdateModal,
  setAutoCheck,
  setUpdateChannel,
  subscribeAppUpdateState,
} from "../../lib/appUpdate";
import { getDesktopPlatform, isDesktopApp, supportsDesktopSystemControls } from "../../lib/desktopBridge";
import {
  VERSION_ROW_TAPS,
  VERSION_ROW_WINDOW_MS,
  createTapStreak,
  openIcedAmericanoEasterEgg,
} from "../../lib/icedAmericanoEasterEgg";
import { relayClient } from "../../lib/relayClient";
import { formatUpdateProgressHeadline } from "../../lib/updateProgress";
import { useI18n } from "../../lib/i18n";
const LegacyMigration = lazy(() =>
  import("../../ui/LegacyMigration").then((m) => ({ default: m.LegacyMigration })),
);
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { DeveloperOptionsSection } from "./DeveloperOptionsSection";
import { ManagedRelayRow } from "./ManagedRelayRow";
import { SystemRuntimeControls, useSystemRuntimeState } from "./SystemRuntimeControls";
import { TelemetryRow } from "./TelemetryRow";

export interface SystemSectionProps {
  migrationAgents: Agent[];
  localePref: LocalePref;
  resolvedLocale: Locale;
  switchingStyle: boolean;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onMigrationStarted: (topic: Topic) => void;
  onOpenMigrationTopic?: (topicId: string) => void;
  onConfigureMembers: () => void;
}

type AppUpdateState = ReturnType<typeof getAppUpdateState>;

function LanguageRow({
  localePref,
  resolvedLocale,
  switchingStyle,
  onSelectLocale,
}: Pick<SystemSectionProps, "localePref" | "resolvedLocale" | "switchingStyle" | "onSelectLocale">) {
  const { t } = useI18n();
  return (
    <div className="general-inset-row">
      <div className="general-row-copy">
        <div className="general-row-inline">
          <span className="general-row-title">{t("general.language.title")}</span>
          <span className="general-row-hint">
            {localePref === "auto"
              ? t("general.language.hintAuto", {
                  resolved:
                    resolvedLocale === "en"
                      ? t("general.language.resolved.en")
                      : t("general.language.resolved.zh-CN"),
                })
              : t("general.language.hintManual")}
          </span>
        </div>
      </div>
      <div className="general-row-ctrl">
        <div className="seg" role="group" aria-label={t("general.language.title")}>
          <button
            type="button"
            className={`seg-btn${localePref === "zh-CN" ? " is-active" : ""}`}
            aria-pressed={localePref === "zh-CN"}
            disabled={switchingStyle}
            onClick={() => void onSelectLocale("zh-CN")}
          >
            <span>{t("general.language.zhCN")}</span>
          </button>
          <button
            type="button"
            className={`seg-btn${localePref === "en" ? " is-active" : ""}`}
            aria-pressed={localePref === "en"}
            disabled={switchingStyle}
            onClick={() => void onSelectLocale("en")}
          >
            <span>{t("general.language.en")}</span>
          </button>
          <button
            type="button"
            className={`seg-btn${localePref === "auto" ? " is-active" : ""}`}
            aria-pressed={localePref === "auto"}
            disabled={switchingStyle}
            onClick={() => void onSelectLocale("auto")}
          >
            <span>{t("general.language.auto")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface UpdateSettingsRowsProps {
  updateState: AppUpdateState;
  savingAutoCheck: boolean;
  autoCheckError: string;
  savingChannel: boolean;
  channelError: string;
  onSaveAutoCheck: (enabled: boolean) => void;
  onSaveChannel: (channel: UpdateChannel) => void;
}

function UpdateSettingsRows({
  updateState,
  savingAutoCheck,
  autoCheckError,
  savingChannel,
  channelError,
  onSaveAutoCheck,
  onSaveChannel,
}: UpdateSettingsRowsProps) {
  const { L } = useI18n();
  const sourceLabel = updateState.status.sourceName?.trim() || "GitHub";
  return (
    <>
      <div className="general-inset-row">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("自动检查更新", "Auto-check updates")}</span>
            <span className="general-row-hint" aria-live="polite">
              {autoCheckError ||
                (updateState.autoCheck === null
                  ? L("暂未读取到设置", "Not loaded yet")
                  : updateState.autoCheck
                    ? L(
                        `定期检查 ${sourceLabel} 新版本，安装前需确认`,
                        `Checks ${sourceLabel} periodically; always confirms before installing`,
                      )
                    : L(`仅手动检查时访问 ${sourceLabel}`, `Only contacts ${sourceLabel} when you check manually`))}
            </span>
          </div>
        </div>
        <div className="general-row-ctrl">
          <div className="seg" role="group" aria-label={L("自动检查更新", "Auto-check updates")}>
            {[true, false].map((enabled) => (
              <button
                key={String(enabled)}
                type="button"
                className={`seg-btn${updateState.autoCheck === enabled ? " is-active" : ""}`}
                aria-pressed={updateState.autoCheck === enabled}
                disabled={savingAutoCheck}
                onClick={() => onSaveAutoCheck(enabled)}
              >
                <span>{enabled ? L("开启", "On") : L("关闭", "Off")}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="inset-div" />

      <div className="general-inset-row">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("更新频道", "Release channel")}</span>
            <span className="general-row-hint" aria-live="polite">
              {channelError ||
                (updateState.channel === null
                  ? L("暂未读取到设置", "Not loaded yet")
                  : updateState.channel === "beta"
                    ? L("接收团队日常协作的 Beta 预发布版与正式版", "Receive beta pre-releases and stable releases")
                    : isPrereleaseVersion(updateState.status.currentVersion)
                      ? L(
                          "当前为 Beta 版，将在下个正式版发布时自动切回",
                          "Running beta — will switch back on the next stable release",
                        )
                      : L("仅接收经过验证的正式版（推荐）", "Verified stable releases only (recommended)"))}
            </span>
          </div>
        </div>
        <div className="general-row-ctrl">
          <div className="seg" role="group" aria-label={L("更新频道", "Release channel")}>
            {(
              [
                ["stable", L("正式版", "Stable")],
                ["beta", L("Beta 版", "Beta")],
              ] as const
            ).map(([ch, label]) => (
              <button
                key={ch}
                type="button"
                className={`seg-btn${updateState.channel === ch ? " is-active" : ""}`}
                aria-pressed={updateState.channel === ch}
                disabled={savingChannel}
                onClick={() => onSaveChannel(ch)}
              >
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function getUpdateStatusCopy(
  updateState: AppUpdateState,
  desktopApp: boolean,
  L: ReturnType<typeof useI18n>["L"],
): { title: string; hint: string; isStalled: boolean } {
  const { status, checkError } = updateState;
  const isLatestBeta = status.latestPrerelease || isPrereleaseVersion(status.latestVersion);
  const betaTag = isLatestBeta ? " Beta " : "";
  const betaPrefix = isLatestBeta ? "Beta " : "";

  const title =
    checkError ||
    (status.state === "waiting_idle"
      ? status.latestVersion
        ? L(
            `新版本 ${status.latestVersion} 已安装完成，可等待空闲自动重启或立即重启`,
            `${status.latestVersion} is installed — wait until idle or restart now`,
          )
        : L(
            "新版本已安装完成，可等待空闲自动重启或立即重启",
            "Update installed — wait until idle or restart now",
          )
      : status.state === "auth_required"
      ? status.authHint || L("需要登录后才能检查新版本", "Sign in required to check for updates")
      : status.available
      ? L(
          `发现${betaTag}新版本 ${status.latestVersion}，可查看更新内容并一键升级`,
          `${betaPrefix}Update ${status.latestVersion} available — view release notes and upgrade`,
        )
      : status.state === "up_to_date"
        ? L("当前已是最新版本", "Up to date")
        : status.error
          ? L(`检查失败：${status.error}`, `Check failed: ${status.error}`)
          : desktopApp
            ? (status.supportsHotHandover ?? getDesktopPlatform() !== "windows")
              ? L("桌面客户端支持应用内下载校验并无中断热切换重启", "Desktop app supports in-app download, verification, and seamless restart")
              : L("桌面客户端支持应用内下载校验并自动重启更新", "Desktop app supports in-app download, verification, and auto-restart")
            : (status.supportsHotHandover ?? true)
              ? L("Web 服务支持检查更新与无中断热交接升级", "Web service supports seamless zero-downtime handover upgrades")
              : L("Web 服务支持检查更新与自动升级", "Web service supports automatic in-place upgrades"));

  const prog =
    status.state === "downloading" || status.state === "installing"
      ? formatUpdateProgressHeadline(status)
      : null;

  const hint = prog
    ? `${prog.pillLabel}${prog.stats ? ` · ${prog.stats}` : ""}`
    : status.state === "restarting"
      ? L("正在重启切换新版本…", "Restarting to switch version…")
      : status.state === "waiting_idle"
        ? status.latestVersion
          ? L(`新版本 ${status.latestVersion} 已就绪，待重启`, `${status.latestVersion} ready to restart`)
          : L("新版本已就绪，待重启", "Update ready to restart")
        : status.state === "auth_required"
          ? status.authHint || L("需登录后检查更新", "Sign in required")
          : status.state === "error" && status.error
            ? L(`更新失败：${status.error}`, `Update failed: ${status.error}`)
            : status.available
              ? L(`发现${betaTag}新版本 ${status.latestVersion}`, `${betaPrefix}${status.latestVersion} available`)
              : status.state === "up_to_date"
                ? L("已是最新版本", "Up to date")
                : status.error
                  ? L(`检查失败：${status.error}`, `Check failed: ${status.error}`)
                  : (status.supportsHotHandover ?? !(desktopApp && getDesktopPlatform() === "windows"))
                    ? L("支持无中断热更新", "Seamless updates supported")
                    : L("支持应用内自动更新", "In-app updates supported");

  const isStalled = Boolean(prog?.tone === "warn");
  return { title, hint, isStalled };
}

function AppVersionRow({ updateState, desktopApp }: { updateState: AppUpdateState; desktopApp: boolean }) {
  const { t, L } = useI18n();
  const { title, hint, isStalled } = getUpdateStatusCopy(updateState, desktopApp, L);
  const versionStreakRef = useRef(
    createTapStreak({ target: VERSION_ROW_TAPS, windowMs: VERSION_ROW_WINDOW_MS }),
  );
  const nudgeTimerRef = useRef<number | null>(null);
  const [versionNudge, setVersionNudge] = useState(false);
  useEffect(() => {
    return () => {
      if (nudgeTimerRef.current !== null) window.clearTimeout(nudgeTimerRef.current);
    };
  }, []);
  const handleVersionTap = () => {
    const res = versionStreakRef.current.tap();
    if (res.triggered) {
      setVersionNudge(false);
      openIcedAmericanoEasterEgg();
      return;
    }
    if (res.count >= 3) {
      setVersionNudge(false);
      if (nudgeTimerRef.current !== null) window.clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = window.setTimeout(() => {
        setVersionNudge(true);
        nudgeTimerRef.current = window.setTimeout(() => {
          setVersionNudge(false);
          nudgeTimerRef.current = null;
        }, 180);
      }, 0);
    }
  };
  const currentVersion = updateState.status.currentVersion;
  const versionLabel = currentVersion
    ? /^[vV]/.test(currentVersion)
      ? currentVersion
      : `v${currentVersion}`
    : "";
  const busyStates = new Set(["downloading", "installing", "restarting", "waiting_idle"]);
  const st = updateState.status.state;
  const isBusyOrReady = busyStates.has(st) || updateState.reloadNeeded;
  const isError = st === "error";
  const isDownloadAuthRequired = st === "auth_required" && updateState.status.available;
  const isCheckAuthRequired = st === "auth_required" && !updateState.status.available;
  const showDirectAction =
    isBusyOrReady || isError || isDownloadAuthRequired || Boolean(updateState.autoCheck && updateState.status.available);
  const directLabel = isBusyOrReady
    ? st === "waiting_idle"
      ? L("查看并重启", "Restart")
      : L("查看进度", "Progress")
    : isDownloadAuthRequired
      ? L("重新登录并更新", "Sign in & update")
      : isError
        ? L("查看并重试", "Retry")
        : L("查看更新", "View update");

  const hintColor = isError
    ? "var(--danger)"
    : isStalled || isDownloadAuthRequired
      ? "var(--amber)"
      : undefined;

  return (
    <div className="general-inset-row">
      <div className="general-row-copy" title={title}>
        <div className="general-row-inline">
          <span
            className={`general-row-title${versionNudge ? " is-easter-nudge" : ""}`}
            onClick={handleVersionTap}
          >
            Clowder AI {versionLabel}
          </span>
          {isPrereleaseVersion(currentVersion) && <span className="general-beta-tag">Beta</span>}
          <span className="general-row-hint" style={{ fontVariantNumeric: "tabular-nums", ...(hintColor ? { color: hintColor } : {}) }}>{hint}</span>
        </div>
        {updateState.checkError && <div className="general-row-feedback">{updateState.checkError}</div>}
      </div>
      <div className="general-row-ctrl">
        <button type="button" className="btn btn-sm" onClick={() => openChangelogModal()}>
          <span>{L("更新日志", "Changelog")}</span>
        </button>
        <button
          type="button"
          className={isCheckAuthRequired ? "btn btn-sm primary" : "btn btn-sm"}
          disabled={updateState.reloadNeeded || updateState.checking || busyStates.has(st)}
          onClick={() => void checkForAppUpdate({ openModalOnAvailable: true })}
        >
          <RefreshSpinner active={updateState.checking} size={12} />
          <span>
            {updateState.checking
              ? t("general.update.checking")
              : isCheckAuthRequired
                ? updateState.status.authLabel || L("登录检查更新", "Sign in to check")
                : t("general.update.checkNow")}
          </span>
        </button>
        {updateState.reloadNeeded ? (
          <button type="button" className="btn btn-sm primary" onClick={() => void applyAppUpdate()}>
            <span>{L("刷新页面", "Reload page")}</span>
          </button>
        ) : st === "waiting_idle" ? (
          <button type="button" className="btn btn-sm primary" onClick={() => openUpdateModal()}>
            <span>{L("立即重启", "Restart now")}</span>
          </button>
        ) : showDirectAction ? (
          <button type="button" className="btn btn-sm primary" onClick={() => openUpdateModal()}>
            <span>{directLabel}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function useAppUpdatePreferences(updateState: AppUpdateState) {
  const { L } = useI18n();
  const [savingAutoCheck, setSavingAutoCheck] = useState(false);
  const [autoCheckError, setAutoCheckError] = useState("");
  const [savingChannel, setSavingChannel] = useState(false);
  const [channelError, setChannelError] = useState("");

  const saveAutoCheck = async (enabled: boolean) => {
    if (enabled === updateState.autoCheck) return;
    setSavingAutoCheck(true);
    setAutoCheckError("");
    try {
      await setAutoCheck(enabled);
    } catch {
      setAutoCheckError(L("保存失败，请重试", "Failed to save. Please try again."));
    } finally {
      setSavingAutoCheck(false);
    }
  };

  const saveUpdateChannel = async (channel: UpdateChannel) => {
    if (channel === updateState.channel) return;
    setSavingChannel(true);
    setChannelError("");
    try {
      await setUpdateChannel(channel);
    } catch {
      setChannelError(L("保存失败，请重试", "Failed to save. Please try again."));
    } finally {
      setSavingChannel(false);
    }
  };

  return { savingAutoCheck, autoCheckError, savingChannel, channelError, saveAutoCheck, saveUpdateChannel };
}

export function SystemSection({
  migrationAgents,
  localePref,
  resolvedLocale,
  switchingStyle,
  onSelectLocale,
  onMigrationStarted,
  onOpenMigrationTopic,
  onConfigureMembers,
}: SystemSectionProps) {
  const { L } = useI18n();
  const isRemote = relayClient.isRemoteMode();
  const desktopApp = isDesktopApp() && !isRemote;
  const [manualRequested, setManualRequested] = useState(false);
  const ctrl = useSystemRuntimeState(supportsDesktopSystemControls() && !isRemote);
  const updateState = useSyncExternalStore(
    subscribeAppUpdateState,
    getAppUpdateState,
    getAppUpdateState,
  );
  const prefs = useAppUpdatePreferences(updateState);

  return (
    <>
      <div className="general-sec-head general-sec-gap">
        <span>{L("语言与系统", "Language & System")}</span>
      </div>

      <div className="inset-group">
        <LanguageRow
          localePref={localePref}
          resolvedLocale={resolvedLocale}
          switchingStyle={switchingStyle}
          onSelectLocale={onSelectLocale}
        />
        <div className="inset-div" />

        <UpdateSettingsRows
          updateState={updateState}
          savingAutoCheck={prefs.savingAutoCheck}
          autoCheckError={prefs.autoCheckError}
          savingChannel={prefs.savingChannel}
          channelError={prefs.channelError}
          onSaveAutoCheck={(enabled) => void prefs.saveAutoCheck(enabled)}
          onSaveChannel={(ch) => void prefs.saveUpdateChannel(ch)}
        />
        <div className="inset-div" />

        <TelemetryRow />
        <div className="inset-div" />

        <ManagedRelayRow />

        <AppVersionRow updateState={updateState} desktopApp={desktopApp} />
        <div className="inset-div" />

        <SystemRuntimeControls ctrl={ctrl} />
        <DeveloperOptionsSection state={ctrl.desktopState} pid={ctrl.runtime?.pid ?? 0} onOpenTopic={onOpenMigrationTopic}
          onRequestLegacyMigration={manualRequested ? undefined : () => setManualRequested(true)} />
      </div>

      {manualRequested && <>
        <div className="general-sec-head general-sec-gap">
          <span>{L("从旧版 Clowder AI 搬家", "Move from Clowder AI")}</span>
          <span className="general-sec-note">
            {L("只读扫描，在话题里确认后再迁移", "Read-only scan; confirm scope in a topic before migrating")}
          </span>
        </div>
        <Suspense fallback={null}>
          <LegacyMigration
            autoFocusPath
            agents={migrationAgents}
            onStarted={onMigrationStarted}
            onOpenTopic={onOpenMigrationTopic}
            onConfigure={onConfigureMembers}
          />
        </Suspense>
      </>}
    </>
  );
}
