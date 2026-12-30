import { FileText, FolderOpen, RefreshCw, RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  api,
  type SystemOpenTarget,
  type SystemRestartMode,
  type SystemRuntimeInfo,
} from "../../lib/api";
import { notifyRestartInProgress, retryBackendConnection } from "../../lib/backendConnection";
import {
  isDesktopApp,
  subscribeDesktopSystemState,
  supportsDesktopSystemControls,
  type DesktopSystemState,
} from "../../lib/desktopBridge";
import {
  fetchDesktopSystemState,
  openLocalSystemPath,
  reloadAppInterface,
  requestSystemRestart,
  setDesktopAutostart,
  subscribeSyncedResource,
  waitForRestartRecovery,
} from "../../lib/desktopSystem";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import { RefreshSpinner } from "../../ui/WorkingIndicator";

function formatRuntimeSummary(
  runtime: SystemRuntimeInfo | null,
  desktopState: DesktopSystemState | null,
  desktopApp: boolean,
  L: (zh: string, en: string) => string,
): string {
  const parts: string[] = [];
  if (desktopApp) {
    parts.push(
      desktopState?.mode === "attached"
        ? L("外置后台服务", "External server")
        : L("桌面内置服务", "Embedded server"),
    );
  } else {
    parts.push(L("本地 Web 服务", "Local web server"));
  }
  const rawUrl = desktopState?.backendUrl || runtime?.listenUrl || "";
  if (rawUrl) {
    parts.push(rawUrl.replace(/^https?:\/\//, ""));
  }
  const hot = desktopState?.supportsHotHandover ?? runtime?.supportsHotHandover;
  if (hot) {
    parts.push(L("重启不中断干活", "Zero-downtime restart"));
  }
  return parts.join(" · ");
}

function formatTopicSample(topics: string[], L: (zh: string, en: string) => string): string {
  if (topics.length === 0) return "";
  if (topics.length <= 3) return topics.join(L("、", ", "));
  const head = topics.slice(0, 3).join(L("、", ", "));
  return L(`${head} 等 ${topics.length} 个`, `${head} and ${topics.length} total`);
}

function AutostartRow({
  enabled,
  saving,
  error,
  onToggle,
}: {
  enabled: boolean;
  saving: boolean;
  error: string;
  onToggle: (next: boolean) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="general-inset-row">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("开机自启", "Launch at login")}</span>
            <span className="general-row-hint" aria-live="polite">
              {error ||
                (enabled
                  ? L("登录系统时自动启动，与系统托盘同步", "Starts automatically at login (synced with system tray)")
                  : L("仅手动打开时启动，与系统托盘同步", "Launch manually only (synced with system tray)"))}
            </span>
          </div>
        </div>
        <div className="general-row-ctrl">
          <div className="seg" role="group" aria-label={L("开机自启", "Launch at login")}>
            {[true, false].map((val) => (
              <button
                key={String(val)}
                type="button"
                className={`seg-btn${enabled === val ? " is-active" : ""}`}
                aria-pressed={enabled === val}
                disabled={saving}
                onClick={() => onToggle(val)}
              >
                <span>{val ? L("开启", "On") : L("关闭", "Off")}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="inset-div" />
    </>
  );
}

function RestartConfirmBar({
  topics,
  restarting,
  onRestart,
  onCancel,
}: {
  topics: string[];
  restarting: boolean;
  onRestart: (mode: SystemRestartMode) => void;
  onCancel: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="general-restart-confirm" role="alert">
      <div className="general-restart-confirm-text">
        {L(
          `当前有 ${topics.length} 个话题正在运行（${formatTopicSample(topics, L)}）。请选择重启方式：`,
          `${topics.length} topic(s) are running (${formatTopicSample(topics, L)}). Choose how to restart:`,
        )}
      </div>
      <div className="general-restart-confirm-actions">
        <button
          type="button"
          className="btn btn-sm primary"
          disabled={restarting}
          onClick={() => onRestart("when_idle")}
        >
          <span>{L("等任务完成自动重启", "Restart when idle")}</span>
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={restarting}
          onClick={() => onRestart("now")}
        >
          <span>{L("立即重启（自动续跑）", "Restart now (auto-resume)")}</span>
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={restarting}
          onClick={onCancel}
        >
          <span>{L("取消", "Cancel")}</span>
        </button>
      </div>
    </div>
  );
}

export function useSystemRuntimeState(hasDesktopSystem: boolean) {
  const { L } = useI18n();
  const [runtime, setRuntime] = useState<SystemRuntimeInfo | null>(null);
  const [desktopState, setDesktopState] = useState<DesktopSystemState | null>(null);
  const [savingAutostart, setSavingAutostart] = useState(false);
  const [autostartError, setAutostartError] = useState("");
  const [restarting, setRestarting] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [openingTarget, setOpeningTarget] = useState<SystemOpenTarget | null>(null);
  const [pendingIdleTopics, setPendingIdleTopics] = useState<string[] | null>(null);
  const [confirmTopics, setConfirmTopics] = useState<string[] | null>(null);
  const [feedback, setFeedback] = useState("");

  const applyDesktopState = useCallback((next: DesktopSystemState, source: "fetch" | "stream") => {
    setDesktopState(next);
    if (source === "stream") setAutostartError("");
    if (next.pendingIdleRestart) {
      setPendingIdleTopics(next.workingTopics ?? []);
    }
  }, []);

  const refreshRuntime = useCallback(async () => {
    try {
      const rt = await api.getSystemRuntime();
      setRuntime(rt);
      if (rt.pendingIdleRestart) {
        setPendingIdleTopics(rt.workingTopics ?? []);
      }
    } catch {
      // ignore transient runtime fetch errors
    }
  }, []);

  const refreshState = useCallback(async () => {
    await refreshRuntime();
    if (!hasDesktopSystem) return;
    const desk = await fetchDesktopSystemState().catch(() => null);
    if (desk) applyDesktopState(desk, "fetch");
  }, [applyDesktopState, hasDesktopSystem, refreshRuntime]);

  useEffect(() => {
    void refreshRuntime();
    if (!hasDesktopSystem) return;
    const synced = subscribeSyncedResource({
      fetch: fetchDesktopSystemState,
      subscribe: subscribeDesktopSystemState,
      onData: applyDesktopState,
    });
    return synced.unsubscribe;
  }, [applyDesktopState, hasDesktopSystem, refreshRuntime]);

  const toggleAutostart = async (next: boolean) => {
    if (!desktopState || next === desktopState.autostartEnabled || savingAutostart) return;
    setSavingAutostart(true);
    setAutostartError("");
    try {
      const updated = await setDesktopAutostart(next);
      setDesktopState(updated);
    } catch {
      setAutostartError(L("保存失败，请重试", "Failed to save. Please try again."));
    } finally {
      setSavingAutostart(false);
    }
  };

  const reloadUI = async () => {
    if (reloading) return;
    setReloading(true);
    setFeedback("");
    try {
      await reloadAppInterface();
    } finally {
      setReloading(false);
    }
  };

  const openPath = async (target: SystemOpenTarget) => {
    if (openingTarget) return;
    setOpeningTarget(target);
    setFeedback("");
    try {
      const res = await openLocalSystemPath(target);
      if (target === "log" && res.fallback) {
        setFeedback(
          L(
            "当前尚未生成 server.log，已为你打开数据目录。",
            "server.log has not been created yet; opened the data folder instead.",
          ),
        );
      }
    } catch (err) {
      setFeedback(
        err instanceof Error && err.message
          ? err.message
          : L("打开失败，请确认本机访问权限", "Failed to open local path."),
      );
    } finally {
      setOpeningTarget(null);
    }
  };

  const triggerRestart = async (mode: SystemRestartMode) => {
    if (restarting) return;
    setRestarting(true);
    setFeedback("");
    setConfirmTopics(null);
    try {
      const prevPid = runtime?.pid ?? 0;
      const res = await requestSystemRestart(mode, "settings manual restart");
      if (res.status === "confirm_required") {
        setConfirmTopics(res.workingTopics ?? []);
        return;
      }
      if (res.status === "waiting_idle") {
        setPendingIdleTopics(res.workingTopics ?? []);
        setFeedback(
          L(
            "已预约空闲后自动重启：当前任务完成后将自动完成重启。",
            "Scheduled automatic restart once all active tasks finish.",
          ),
        );
        return;
      }
      notifyRestartInProgress(18_000);
      setFeedback(
        res.strategy === "hot_handover"
          ? L("正在无中断热重启，活跃任务不受影响…", "Restarting seamlessly without interrupting active tasks…")
          : L("正在重启服务并等待恢复…", "Restarting service and waiting for recovery…"),
      );
      const recovered = await waitForRestartRecovery(prevPid);
      if (recovered) {
        await retryBackendConnection();
        await refreshState();
        setFeedback(L("重启完成，服务已恢复。", "Restart complete. Service is back online."));
      } else {
        setFeedback(
          L("重启请求已发出，若界面未自动刷新可点击「刷新界面」。", "Restart triggered. Click Reload UI if the page has not refreshed."),
        );
      }
    } catch (err) {
      setFeedback(
        err instanceof Error && err.message
          ? L(`重启失败：${err.message}`, `Restart failed: ${err.message}`)
          : L("重启失败，请重试", "Restart failed. Please try again."),
      );
    } finally {
      setRestarting(false);
    }
  };

  return {
    runtime,
    desktopState,
    savingAutostart,
    autostartError,
    restarting,
    reloading,
    openingTarget,
    pendingIdleTopics,
    confirmTopics,
    feedback,
    setConfirmTopics,
    toggleAutostart,
    reloadUI,
    openPath,
    triggerRestart,
  };
}

export function SystemRuntimeControls({ ctrl }: { ctrl: ReturnType<typeof useSystemRuntimeState> }) {
  const { L } = useI18n();
  const isRemote = relayClient.isRemoteMode();
  const desktopApp = isDesktopApp() && !isRemote;
  const hasDesktopSystem = supportsDesktopSystemControls() && !isRemote;

  const canRestart = Boolean(ctrl.desktopState?.canRestart || ctrl.runtime?.canRestart);
  const canOpenLocal = Boolean(hasDesktopSystem || ctrl.runtime?.canOpenLocalPaths);
  const supportsHot = ctrl.desktopState?.supportsHotHandover ?? ctrl.runtime?.supportsHotHandover ?? false;
  const runtimeHint = formatRuntimeSummary(ctrl.runtime, ctrl.desktopState, desktopApp, L);

  return (
    <>
      {ctrl.desktopState?.autostartSupported && (
        <AutostartRow
          enabled={ctrl.desktopState.autostartEnabled}
          saving={ctrl.savingAutostart}
          error={ctrl.autostartError}
          onToggle={(next) => void ctrl.toggleAutostart(next)}
        />
      )}

      <div className="general-inset-row general-runtime-row">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("运行控制与日志", "Runtime & Logs")}</span>
            <span className="general-row-hint">
              {ctrl.pendingIdleTopics !== null
                ? L(
                    `已预约：待当前 ${Math.max(1, ctrl.pendingIdleTopics.length)} 个任务完成后自动重启`,
                    `Scheduled: will restart once ${Math.max(1, ctrl.pendingIdleTopics.length)} active task(s) finish`,
                  )
                : runtimeHint || L("刷新界面、查看本地日志或重启服务", "Reload UI, inspect logs, or restart")}
            </span>
          </div>
          {ctrl.feedback && (
            <div className="general-row-feedback" aria-live="polite">
              {ctrl.feedback}
            </div>
          )}
          {ctrl.confirmTopics && ctrl.confirmTopics.length > 0 && (
            <RestartConfirmBar
              topics={ctrl.confirmTopics}
              restarting={ctrl.restarting}
              onRestart={(mode) => void ctrl.triggerRestart(mode)}
              onCancel={() => ctrl.setConfirmTopics(null)}
            />
          )}
        </div>
        <div className="general-row-ctrl general-runtime-ctrl">
          <button
            type="button"
            className="btn btn-sm"
            disabled={ctrl.reloading || ctrl.restarting}
            title={L("仅刷新前端界面并重连，不中断任何后台任务", "Reload the UI and reconnect without interrupting background tasks")}
            onClick={() => void ctrl.reloadUI()}
          >
            {ctrl.reloading ? <RefreshSpinner active size={12} /> : <RefreshCw size={12} />}
            <span>{L("刷新界面", "Reload UI")}</span>
          </button>

          {canOpenLocal && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={ctrl.openingTarget !== null}
                title={ctrl.desktopState?.logPath || ctrl.runtime?.logPath || L("打开运行日志 server.log", "Open server.log")}
                onClick={() => void ctrl.openPath("log")}
              >
                <FileText size={12} />
                <span>{L("运行日志", "Log file")}</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={ctrl.openingTarget !== null}
                title={ctrl.desktopState?.dataDir || ctrl.runtime?.dataDir || L("在文件管理器中打开数据目录", "Open data folder")}
                onClick={() => void ctrl.openPath("data_dir")}
              >
                <FolderOpen size={12} />
                <span>{L("数据目录", "Data folder")}</span>
              </button>
            </>
          )}

          {canRestart && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={ctrl.restarting}
              title={
                supportsHot
                  ? L("无中断热重启，干活中的话题将在后台平滑排空", "Zero-downtime hot restart; active topics keep running")
                  : L("重启 Clowder AI；如有任务运行可选择空闲后自动重启或自动续跑", "Restart Clowder AI with active task protection")
              }
              onClick={() => void ctrl.triggerRestart("auto")}
            >
              {ctrl.restarting ? <RefreshSpinner active size={12} /> : <RotateCw size={12} />}
              <span>{ctrl.restarting ? L("正在重启…", "Restarting…") : L("重启", "Restart")}</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}
