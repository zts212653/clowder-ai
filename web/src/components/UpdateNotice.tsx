import { WorkingIndicator, RefreshSpinner } from "../ui/WorkingIndicator";
import { AlertCircle, ArrowUp, WifiOff, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import {
  applyAppUpdate,
  dismissUpdateNotice,
  getAppUpdateState,
  getBetaExpiryInfo,
  isPrereleaseVersion,
  openUpdateModal,
  startAppUpdateMonitor,
  subscribeAppUpdateState,
} from "../lib/appUpdate";
import { formatUpdateProgressHeadline } from "../lib/updateProgress";
import {
  getBackendConnectionState,
  retryBackendConnection,
  startBackendConnectionMonitor,
  subscribeBackendConnection,
} from "../lib/backendConnection";
import { reloadAppInterface } from "../lib/desktopSystem";
import {
  dismissCLIUpdateNotice,
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  startCLIUpdateMonitor,
  subscribeCLIUpdateState,
} from "../lib/cliUpdate";
import { useI18n } from "../lib/i18n";
import { shouldShowAppCornerPill } from "../lib/titlebarUpdate";
import { UpdateModal } from "./UpdateModal";
import "./UpdateNotice.css";

function formatTag(raw?: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  return /^[vV]/.test(s) ? s : `v${s}`;
}

interface UpdateNoticeProps {
  onOpenCLISettings?: () => void;
  hideAppCornerPill?: boolean;
}

function resolveAppUpdateLabel(
  update: ReturnType<typeof getAppUpdateState>,
  L: (zh: string, en: string) => string,
): { label: string; actionLabel: string; isBusy: boolean; isWarn: boolean; isWaitingIdle: boolean } {
  const { status, reloadNeeded, reloadVersion } = update;
  const isBusy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";
  const isWaitingIdle = status.state === "waiting_idle";
  const latestTag = formatTag(reloadNeeded ? reloadVersion : status.latestVersion);
  const isDesktop = status.runtimeKind === "desktop";
  const prog = isBusy && status.state !== "restarting" ? formatUpdateProgressHeadline(status) : null;
  const betaExpiry = getBetaExpiryInfo(status.currentVersion, status.buildDate);
  const isDownloadAuthRequired = status.state === "auth_required" && status.available;
  const showBetaExpired =
    Boolean(betaExpiry?.expired) &&
    !reloadNeeded &&
    !isBusy &&
    !isWaitingIdle &&
    !isDownloadAuthRequired &&
    status.state !== "error" &&
    !(update.autoCheck && status.available);
  const isWarn = Boolean(prog?.tone === "warn") || isDownloadAuthRequired || showBetaExpired;

  let label = L("发现新版本", "Update available");
  if (reloadNeeded) {
    label = latestTag
      ? L(`服务已更新至 ${latestTag}`, `Service updated to ${latestTag}`)
      : L("服务已更新", "Service updated");
  } else if (prog) {
    label = latestTag ? `${latestTag} · ${prog.pillLabel}` : prog.pillLabel;
  } else if (status.state === "downloading" || status.state === "installing") {
    label = latestTag
      ? L(`正在更新 ${latestTag}…`, `Updating to ${latestTag}…`)
      : L("正在更新…", "Updating…");
  } else if (status.state === "restarting") {
    label = latestTag
      ? L(`正在重启切换 ${latestTag}…`, `Restarting for ${latestTag}…`)
      : L("正在重启…", "Restarting…");
  } else if (isWaitingIdle) {
    label = latestTag
      ? L(`新版本 ${latestTag} 已就绪`, `${latestTag} is ready`)
      : L("新版本已就绪", "Update ready");
  } else if (isDownloadAuthRequired) {
    label = latestTag
      ? L(`更新 ${latestTag} 需重新登录`, `Sign in to update to ${latestTag}`)
      : L("需要登录以继续更新", "Sign in required to update");
  } else if (status.state === "error") {
    label = status.available
      ? latestTag
        ? L(`更新 ${latestTag} 失败`, `Failed to update to ${latestTag}`)
        : L("更新失败", "Update failed")
      : L("检查更新失败", "Update check failed");
  } else if (showBetaExpired && betaExpiry) {
    label = L(
      `当前 Beta 版已过期（${betaExpiry.ageDays} 天）`,
      `Beta build expired (${betaExpiry.ageDays}d)`,
    );
  } else if (latestTag) {
    const isBeta = Boolean(status.latestPrerelease) || isPrereleaseVersion(latestTag);
    label = isBeta
      ? L(`发现 Beta 新版本 ${latestTag}`, `Beta ${latestTag} available`)
      : isDesktop
        ? L(`发现新版客户端 ${latestTag}`, `Desktop ${latestTag} available`)
        : L(`发现新版本 ${latestTag}`, `Update ${latestTag} available`);
  }

  const actionLabel = reloadNeeded
    ? L("刷新页面", "Reload")
    : isBusy
      ? L("查看进度", "Progress")
      : isWaitingIdle
        ? L("立即重启", "Restart now")
        : isDownloadAuthRequired
          ? L("重新登录", "Sign in")
          : status.state === "error"
            ? L("查看原因", "Details")
            : showBetaExpired
              ? L("检查更新", "Check updates")
              : L("查看更新", "View update");

  return { label, actionLabel, isBusy, isWarn, isWaitingIdle };
}

function resolveCLIUpdateLabel(
  cliUpdate: ReturnType<typeof getCLIUpdateState>,
  L: (zh: string, en: string) => string,
): { cliLabel: string; cliBusy: boolean } {
  const cliSnap = cliUpdate.snapshot;
  const clis = cliSnap.clis ?? [];
  const busyCLIs = clis.filter((c) => c.state === "updating" || c.state === "verifying");
  const batchRunning = Boolean(cliSnap.batch?.running);
  const cliBusy = batchRunning || busyCLIs.length > 0;
  const noticeableCLIs = cliUpdate.noticeableCLIs;

  let cliLabel = "";
  if (batchRunning && cliSnap.batch) {
    const total = Math.max(1, cliSnap.batch.total);
    if (busyCLIs.length > 1) {
      cliLabel = L(
        `正在并行升级 ${busyCLIs.length} 个 CLI（${cliSnap.batch.done}/${total}）…`,
        `Upgrading ${busyCLIs.length} CLIs (${cliSnap.batch.done}/${total})…`,
      );
    } else {
      const idx = Math.min(cliSnap.batch.done + 1, total);
      const currentName = busyCLIs[0]?.label || cliSnap.batch.currentLabel || "CLI";
      cliLabel = L(
        `正在升级 ${currentName} (${idx}/${total})…`,
        `Upgrading ${currentName} (${idx}/${total})…`,
      );
    }
  } else if (busyCLIs.length > 1) {
    cliLabel = L(`正在并行升级 ${busyCLIs.length} 个 CLI…`, `Upgrading ${busyCLIs.length} CLIs…`);
  } else if (busyCLIs.length === 1) {
    cliLabel = L(`正在升级 ${busyCLIs[0].label}…`, `Upgrading ${busyCLIs[0].label}…`);
  } else if (noticeableCLIs.length === 1) {
    const only = noticeableCLIs[0];
    cliLabel = only.latest
      ? L(`${only.label} 有新版本 ${only.latest}`, `${only.label} ${only.latest} available`)
      : L(`${only.label} 有新版本`, `${only.label} update available`);
  } else if (noticeableCLIs.length > 1) {
    cliLabel = L(
      `${noticeableCLIs.length} 个 CLI 有新版本`,
      `${noticeableCLIs.length} CLI updates available`,
    );
  }
  return { cliLabel, cliBusy };
}

function BackendConnectionPill({
  backendConn,
}: {
  backendConn: ReturnType<typeof getBackendConnectionState>;
}) {
  const { L } = useI18n();
  return (
    <div
      className={`update-pill${backendConn.status === "disconnected" ? " is-error" : ""}`}
      role="status"
      aria-live="assertive"
    >
      {backendConn.status === "reconnecting" ? (
        <WorkingIndicator tone="inherit" size={13} />
      ) : (
        <WifiOff size={13} aria-hidden="true" />
      )}
      <span className="update-pill__text">
        {backendConn.status === "reconnecting"
          ? backendConn.handoverInProgress
            ? L("本地服务热切换中…", "Switching local service…")
            : L("正在重连本地服务…", "Reconnecting to local service…")
          : L("与本地服务失去连接", "Disconnected from local service")}
      </span>
      {backendConn.status === "disconnected" && (
        <>
          <button
            type="button"
            className="update-pill__action"
            disabled={backendConn.checking}
            onClick={() => void retryBackendConnection()}
          >
            {L("重试连接", "Reconnect")}
          </button>
          <button
            type="button"
            className="update-pill__action"
            onClick={() => void reloadAppInterface()}
          >
            {L("刷新界面", "Reload UI")}
          </button>
        </>
      )}
    </div>
  );
}

function AppUpdatePill({
  isError,
  isWarn,
  isBusy,
  isWaitingIdle,
  label,
  actionLabel,
  onAction,
}: {
  isError: boolean;
  isWarn: boolean;
  isBusy: boolean;
  isWaitingIdle: boolean;
  label: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const { L } = useI18n();
  const cls = `update-pill${isError ? " is-error" : isWarn ? " is-warn" : ""}`;
  return (
    <div className={cls} role="status" aria-live="polite">
      {isError || isWarn ? (
        <AlertCircle size={13} aria-hidden="true" />
      ) : (
        <RefreshSpinner active={isBusy} size={13} />
      )}
      <span className="update-pill__text">{label}</span>
      <button type="button" className="update-pill__action" onClick={onAction}>
        {actionLabel}
      </button>
      {!isBusy && !isWaitingIdle && (
        <button
          type="button"
          className="update-pill__close"
          aria-label={L("暂不更新", "Dismiss update")}
          title={L("暂不提醒此版本", "Don't remind for this version")}
          onClick={() => dismissUpdateNotice()}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function CLIUpdatePill({
  cliBusy,
  cliLabel,
  onOpenCLISettings,
}: {
  cliBusy: boolean;
  cliLabel: string;
  onOpenCLISettings?: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="update-pill" role="status" aria-live="polite">
      {cliBusy ? (
        <WorkingIndicator tone="inherit" size={13} />
      ) : (
        <ArrowUp size={13} aria-hidden="true" />
      )}
      <span className="update-pill__text">{cliLabel}</span>
      {onOpenCLISettings && (
        <button type="button" className="update-pill__action" onClick={() => onOpenCLISettings()}>
          {cliBusy ? L("查看进度", "Progress") : L("查看升级", "Upgrade")}
        </button>
      )}
      {!cliBusy && (
        <button
          type="button"
          className="update-pill__close"
          aria-label={L("暂不提醒 CLI 更新", "Dismiss CLI updates")}
          title={L("不再提醒当前版本", "Don't remind for current versions")}
          onClick={() => void dismissCLIUpdateNotice()}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function measureCornerNotices(stack: HTMLDivElement) {
  const observer = new ResizeObserver(() => {
    const space = innerHeight - stack.getBoundingClientRect().top;
    document.body.style.setProperty("--corner-notice-space", space + "px");
  });
  observer.observe(stack);
  return () => {
    observer.disconnect();
    document.body.style.removeProperty("--corner-notice-space");
  };
}

/** Quiet HeiNote-style bottom-right corner pills (app update + local CLI updates) + app changelog modal. */
export function UpdateNotice({ onOpenCLISettings, hideAppCornerPill = false }: UpdateNoticeProps) {
  const { L } = useI18n();
  const update = useSyncExternalStore(
    subscribeAppUpdateState,
    getAppUpdateState,
    getAppUpdateState,
  );
  const cliUpdate = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const backendConn = useSyncExternalStore(
    subscribeBackendConnection,
    getBackendConnectionState,
    getBackendConnectionState,
  );

  useEffect(() => startAppUpdateMonitor(), []);
  useEffect(() => startCLIUpdateMonitor(), []);
  useEffect(() => startBackendConnectionMonitor(), []);

  const { status, modalOpen, reloadNeeded } = update;
  const showAppPill = shouldShowAppCornerPill(update, hideAppCornerPill);
  const { label, actionLabel, isBusy, isWarn, isWaitingIdle } = resolveAppUpdateLabel(update, L);
  const { cliLabel, cliBusy } = resolveCLIUpdateLabel(cliUpdate, L);
  const showCLIPill = cliBusy || getCLIUpdateBadgeCount(cliUpdate) > 0;
  const showConnPill = backendConn.status !== "connected";

  if (!showConnPill && !showAppPill && !showCLIPill && !modalOpen) return null;

  return (
    <>
      {(showConnPill || showAppPill || showCLIPill) && (
        <div
          ref={measureCornerNotices}
          className="update-corner-stack"
          role="region"
          aria-label={L("状态与版本通知", "Status and update notifications")}
        >
          {showConnPill && <BackendConnectionPill backendConn={backendConn} />}
          {showAppPill && (
            <AppUpdatePill
              isError={status.state === "error"}
              isWarn={isWarn}
              isBusy={isBusy}
              isWaitingIdle={isWaitingIdle}
              label={label}
              actionLabel={actionLabel}
              onAction={() => (reloadNeeded ? void applyAppUpdate() : openUpdateModal())}
            />
          )}
          {showCLIPill && (
            <CLIUpdatePill
              cliBusy={cliBusy}
              cliLabel={cliLabel}
              onOpenCLISettings={onOpenCLISettings}
            />
          )}
        </div>
      )}
      <UpdateModal update={update} />
    </>
  );
}
